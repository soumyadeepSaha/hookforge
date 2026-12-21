import type { Logger } from 'pino';
import type { Config } from '../config.js';
import type { Db } from '../db/pool.js';
import { queueDepth } from '../metrics.js';

const MAINTENANCE_LOCK_ID = 727_100_002;

/**
 * Periodic housekeeping: data retention and per-project caps. Only one instance in the
 * cluster does the work at a time (pg_try_advisory_lock), so it is safe to run everywhere.
 */
export class Maintenance {
  private timer: NodeJS.Timeout | null = null;
  private gaugeTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly log: Logger,
    private readonly intervalMs = 10 * 60_000,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.runOnce().catch((e) => this.log.error({ err: e.message }, 'maintenance failed')), this.intervalMs);
    this.timer.unref();
    this.gaugeTimer = setInterval(() => void this.sampleQueue().catch(() => undefined), 15_000);
    this.gaugeTimer.unref();
    setTimeout(() => void this.runOnce().catch(() => undefined), 5_000).unref();
    void this.sampleQueue().catch(() => undefined);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.gaugeTimer) clearInterval(this.gaugeTimer);
  }

  async sampleQueue(): Promise<void> {
    const { rows } = await this.db.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM deliveries WHERE status IN ('pending','processing','dead') GROUP BY status`,
    );
    for (const s of ['pending', 'processing', 'dead']) queueDepth.set({ status: s }, rows.find((r) => r.status === s)?.n ?? 0);
  }

  async runOnce(): Promise<{ expired: number; capped: number } | null> {
    const client = await this.db.connect();
    try {
      const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [MAINTENANCE_LOCK_ID]);
      if (!rows[0]?.locked) return null;
      try {
        let expired = 0;
        // Delete in batches to keep transactions and lock times short.
        for (;;) {
          const r = await client.query(
            `DELETE FROM events WHERE id IN (
               SELECT id FROM events WHERE received_at < now() - ($1 || ' days')::interval LIMIT 5000)`,
            [String(this.config.RETENTION_DAYS)],
          );
          expired += r.rowCount ?? 0;
          if ((r.rowCount ?? 0) < 5000) break;
        }
        let capped = 0;
        const over = await client.query<{ project_id: string }>(
          `SELECT project_id FROM events GROUP BY project_id HAVING count(*) > $1`,
          [this.config.MAX_EVENTS_PER_PROJECT],
        );
        for (const { project_id } of over.rows) {
          const r = await client.query(
            `DELETE FROM events WHERE project_id = $1 AND received_at < (
               SELECT received_at FROM events WHERE project_id = $1 ORDER BY received_at DESC OFFSET $2 LIMIT 1)`,
            [project_id, this.config.MAX_EVENTS_PER_PROJECT],
          );
          capped += r.rowCount ?? 0;
        }
        if (expired || capped) this.log.info({ expired, capped }, 'retention cleanup');
        return { expired, capped };
      } finally {
        await client.query('SELECT pg_advisory_unlock($1)', [MAINTENANCE_LOCK_ID]);
      }
    } finally {
      client.release();
    }
  }
}
