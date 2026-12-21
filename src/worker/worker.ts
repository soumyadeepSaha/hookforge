import type { Agent } from 'undici';
import type { Logger } from 'pino';
import type { Config } from '../config.js';
import type { Db } from '../db/pool.js';
import { isRetryableStatus, parseRetryAfterMs, retryDelayMs } from '../lib/backoff.js';
import { signStandardWebhook } from '../lib/crypto.js';
import { publish, type RealtimeBus, type RealtimeMessage } from '../lib/realtime.js';
import { validateDestinationUrl } from '../lib/ssrf.js';
import { deliveryAttempts, deliveryDuration, workerInflight } from '../metrics.js';
import type { DeliveryRow, DestinationRow, EventRow } from '../types.js';
import { createAgent, sendWebhook } from './http.js';

const USER_AGENT = 'HookForge/1.0 (+https://github.com/soumyadeepSaha/hookforge)';
/** Headers from the original request that are safe and useful to pass through to destinations. */
const PASSTHROUGH = ['x-github-event', 'x-github-delivery', 'x-hub-signature-256', 'stripe-signature', 'x-shopify-topic', 'x-shopify-hmac-sha256', 'x-gitlab-event'];

type Claimed = DeliveryRow & { event: EventRow; destination: DestinationRow | null };

/** Simple per-destination token bucket (per process). */
class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  take(key: string, perSec: number): boolean {
    const now = Date.now();
    const b = this.buckets.get(key) ?? { tokens: perSec, at: now };
    b.tokens = Math.min(perSec, b.tokens + ((now - b.at) / 1000) * perSec);
    b.at = now;
    if (b.tokens < 1) {
      this.buckets.set(key, b);
      return false;
    }
    b.tokens -= 1;
    this.buckets.set(key, b);
    if (this.buckets.size > 10_000) this.buckets.clear();
    return true;
  }
}

export class DeliveryWorker {
  private running = false;
  private inflight = new Set<Promise<void>>();
  private wake: (() => void) | null = null;
  private loopPromise: Promise<void> | null = null;
  private readonly agent: Agent;
  private readonly limiter = new RateLimiter();
  private readonly onBus = (msg: RealtimeMessage) => {
    if (msg.kind === 'delivery.created') this.nudge();
  };

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly log: Logger,
    private readonly bus?: RealtimeBus,
  ) {
    this.agent = createAgent(config.BLOCK_PRIVATE_NETWORKS);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.bus?.on('message', this.onBus);
    this.loopPromise = this.loop();
    this.log.info({ concurrency: this.config.WORKER_CONCURRENCY }, 'delivery worker started');
  }

  /** Wake the poll loop early (new work was enqueued). */
  nudge(): void {
    this.wake?.();
  }

  async stop(graceMs = 25_000): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.bus?.off('message', this.onBus);
    this.nudge();
    await this.loopPromise;
    const deadline = new Promise((r) => setTimeout(r, graceMs).unref());
    await Promise.race([Promise.allSettled([...this.inflight]), deadline]);
    await this.agent.close().catch(() => undefined);
    this.log.info('delivery worker stopped');
  }

  private async loop(): Promise<void> {
    while (this.running) {
      let claimed: Claimed[] = [];
      const free = this.config.WORKER_CONCURRENCY - this.inflight.size;
      if (free > 0) {
        try {
          claimed = await this.claim(free);
        } catch (err) {
          this.log.error({ err: (err as Error).message }, 'failed to claim deliveries');
        }
      }
      for (const d of claimed) {
        const p = this.process(d)
          .catch((err) => this.log.error({ err: (err as Error).message, delivery: d.id }, 'delivery processing crashed'))
          .finally(() => {
            this.inflight.delete(p);
            workerInflight.set(this.inflight.size);
            this.nudge();
          });
        this.inflight.add(p);
      }
      workerInflight.set(this.inflight.size);
      // A full batch means more work is probably waiting: go again immediately.
      if (claimed.length > 0 && claimed.length === free) continue;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, this.config.WORKER_POLL_MS);
        this.wake = () => {
          clearTimeout(t);
          this.wake = null;
          resolve();
        };
      });
    }
  }

  /** Atomically leases due deliveries. SKIP LOCKED lets any number of workers share the queue. */
  async claim(limit: number): Promise<Claimed[]> {
    const leaseMs = this.config.DELIVERY_TIMEOUT_MS + 60_000;
    const { rows } = await this.db.query<DeliveryRow>(
      `WITH due AS (
         SELECT id FROM deliveries
         WHERE (status = 'pending' AND next_attempt_at <= now())
            OR (status = 'processing' AND locked_until < now())
         ORDER BY next_attempt_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE deliveries d
          SET status = 'processing', locked_until = now() + ($2 || ' milliseconds')::interval, updated_at = now()
         FROM due WHERE d.id = due.id
       RETURNING d.*`,
      [limit, String(leaseMs)],
    );
    if (rows.length === 0) return [];
    const [events, dests] = await Promise.all([
      this.db.query<EventRow>('SELECT * FROM events WHERE id = ANY($1)', [rows.map((r) => r.event_id)]),
      this.db.query<DestinationRow>('SELECT * FROM destinations WHERE id = ANY($1)', [rows.map((r) => r.destination_id)]),
    ]);
    const evById = new Map(events.rows.map((e) => [e.id, e]));
    const dstById = new Map(dests.rows.map((d) => [d.id, d]));
    const out: Claimed[] = [];
    for (const r of rows) {
      const event = evById.get(r.event_id);
      if (!event) {
        await this.db.query(`UPDATE deliveries SET status='cancelled', last_error='event no longer exists', locked_until=NULL, completed_at=now() WHERE id=$1`, [r.id]);
        continue;
      }
      out.push({ ...r, event, destination: dstById.get(r.destination_id) ?? null });
    }
    return out;
  }

  private async reschedule(d: DeliveryRow, at: Date, reason: string): Promise<void> {
    await this.db.query(`UPDATE deliveries SET status='pending', next_attempt_at=$2, locked_until=NULL, last_error=$3, updated_at=now() WHERE id=$1`, [
      d.id,
      at,
      reason,
    ]);
  }

  buildRequest(event: EventRow, dest: DestinationRow, attempt: number, deliveryId: string): { headers: Record<string, string>; body: string } {
    let body: string;
    let contentType = event.content_type ?? 'application/json';
    if (event.raw_body !== null) body = event.raw_body;
    else {
      body = JSON.stringify(event.payload ?? null);
      contentType = 'application/json';
    }
    const ts = Math.floor(Date.now() / 1000);
    const headers: Record<string, string> = {};
    for (const h of PASSTHROUGH) {
      const v = event.headers[h];
      if (v) headers[h] = v;
    }
    Object.assign(headers, dest.headers ?? {});
    Object.assign(headers, {
      'content-type': contentType,
      'user-agent': USER_AGENT,
      // Standard Webhooks: webhook-id is stable across retries so receivers can dedupe.
      'webhook-id': event.id,
      'webhook-timestamp': String(ts),
      'webhook-signature': signStandardWebhook(dest.secret, event.id, ts, body),
      'x-hookforge-event-id': event.id,
      'x-hookforge-delivery-id': deliveryId,
      'x-hookforge-attempt': String(attempt),
    });
    if (event.event_type) headers['x-hookforge-event-type'] = event.event_type;
    if (event.source_id) headers['x-hookforge-source-id'] = event.source_id;
    return { headers, body };
  }

  private async process(d: Claimed): Promise<void> {
    const dest = d.destination;
    if (!dest) {
      await this.db.query(`UPDATE deliveries SET status='cancelled', last_error='destination deleted', locked_until=NULL, completed_at=now() WHERE id=$1`, [d.id]);
      return;
    }
    if (!dest.enabled) {
      await this.reschedule(d, new Date(Date.now() + 60_000), 'destination disabled; waiting');
      return;
    }
    if (dest.circuit_open_until && dest.circuit_open_until.getTime() > Date.now()) {
      await this.reschedule(d, dest.circuit_open_until, 'circuit breaker open; waiting for cooldown');
      return;
    }
    if (dest.rate_limit_per_sec && !this.limiter.take(dest.id, dest.rate_limit_per_sec)) {
      await this.reschedule(d, new Date(Date.now() + 1000 + Math.random() * 1000), 'rate limited');
      return;
    }

    const attemptNo = d.attempts + 1;
    const { headers, body } = this.buildRequest(d.event, dest, attemptNo, d.id);
    const timeout = Math.min(dest.timeout_ms, this.config.DELIVERY_TIMEOUT_MS);
    let res: Awaited<ReturnType<typeof sendWebhook>>;
    try {
      // Re-checked on every attempt: IP literals never reach the DNS lookup guard, and the
      // setting may have been switched on after the destination was saved.
      validateDestinationUrl(dest.url, this.config.BLOCK_PRIVATE_NETWORKS);
      res = await sendWebhook(this.agent, dest.url, headers, body, timeout);
    } catch (err) {
      res = { status: null, headers: null, body: null, durationMs: 0, error: (err as Error).message, permanent: true };
    }
    deliveryDuration.observe(res.durationMs / 1000);

    const ok = res.status !== null && res.status >= 200 && res.status < 300;
    const retryable = !res.permanent && (res.status === null || isRetryableStatus(res.status));
    const maxAttempts = d.max_attempts;
    let status: DeliveryRow['status'];
    let nextAt: Date | null = null;
    if (ok) status = 'succeeded';
    else if (retryable && attemptNo < maxAttempts) {
      status = 'pending';
      const retryAfter = res.status === 429 || res.status === 503 ? parseRetryAfterMs(res.headers?.['retry-after']) : null;
      nextAt = new Date(Date.now() + Math.max(retryDelayMs(attemptNo), retryAfter ?? 0));
    } else status = 'dead';
    const error = ok ? null : (res.error ?? `HTTP ${res.status}`);
    deliveryAttempts.inc({ outcome: ok ? 'success' : status === 'dead' ? 'dead' : 'retry' });

    // Signatures are secrets of a sort: keep them out of the stored request log.
    const loggedHeaders = { ...headers, 'webhook-signature': 'v1,<redacted>' };
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO delivery_attempts (delivery_id, attempt_no, request_url, request_headers, response_status, response_headers, response_body, duration_ms, error)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [d.id, attemptNo, dest.url, JSON.stringify(loggedHeaders), res.status, res.headers ? JSON.stringify(res.headers) : null, res.body, res.durationMs, res.error],
      );
      await client.query(
        `UPDATE deliveries SET status=$2, attempts=$3, next_attempt_at=COALESCE($4, next_attempt_at), locked_until=NULL,
                last_status_code=$5, last_error=$6, last_duration_ms=$7, updated_at=now(),
                completed_at=CASE WHEN $2 IN ('succeeded','dead') THEN now() ELSE NULL END
          WHERE id=$1`,
        [d.id, status, attemptNo, nextAt, res.status, error, res.durationMs],
      );
      if (ok) {
        await client.query('UPDATE destinations SET consecutive_failures=0, circuit_open_until=NULL WHERE id=$1 AND consecutive_failures > 0', [dest.id]);
      } else {
        await client.query(
          `UPDATE destinations SET consecutive_failures = consecutive_failures + 1,
                  circuit_open_until = CASE WHEN consecutive_failures + 1 >= $2 THEN now() + ($3 || ' milliseconds')::interval ELSE circuit_open_until END
            WHERE id=$1`,
          [dest.id, this.config.CIRCUIT_FAILURE_THRESHOLD, String(this.config.CIRCUIT_COOLDOWN_MS)],
        );
      }
      await publish(client, {
        kind: 'delivery.updated',
        project_id: d.project_id,
        id: d.id,
        event_id: d.event_id,
        destination_id: dest.id,
        status,
        attempts: attemptNo,
        last_status_code: res.status,
        last_error: error,
        duration_ms: res.durationMs,
        next_attempt_at: nextAt,
      });
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    this.log.debug({ delivery: d.id, status, code: res.status, ms: res.durationMs }, 'delivery attempt');
  }
}
