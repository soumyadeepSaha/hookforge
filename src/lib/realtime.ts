import { EventEmitter } from 'node:events';
import pg from 'pg';
import type { Logger } from 'pino';
import type { Queryable } from '../db/pool.js';

export const CHANNEL = 'hookforge_events';

export interface RealtimeMessage {
  kind: 'event.received' | 'delivery.created' | 'delivery.updated';
  project_id: string;
  id: string;
  [key: string]: unknown;
}

/** Publishes through Postgres NOTIFY so every instance (web or worker) sees it. */
export async function publish(db: Queryable, msg: RealtimeMessage): Promise<void> {
  let payload = JSON.stringify(msg);
  // NOTIFY payloads are capped at 8000 bytes; trim to the essentials if needed.
  if (payload.length > 7500) payload = JSON.stringify({ kind: msg.kind, project_id: msg.project_id, id: msg.id });
  await db.query('SELECT pg_notify($1, $2)', [CHANNEL, payload]);
}

/**
 * Holds one dedicated LISTEN connection and fans messages out in-process.
 * Reconnects with backoff if the connection drops.
 */
export class RealtimeBus extends EventEmitter {
  private client: pg.Client | null = null;
  private stopped = false;
  private retry = 0;

  constructor(
    private readonly connectionString: string,
    private readonly ssl: boolean,
    private readonly log: Logger,
  ) {
    super();
    this.setMaxListeners(0);
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  private async connect(): Promise<void> {
    const client = new pg.Client({
      connectionString: this.connectionString,
      ssl: this.ssl ? { rejectUnauthorized: false } : undefined,
      application_name: 'hookforge-listener',
    });
    client.on('notification', (n) => {
      if (n.channel !== CHANNEL || !n.payload) return;
      try {
        const msg = JSON.parse(n.payload) as RealtimeMessage;
        this.emit('message', msg);
        this.emit(`project:${msg.project_id}`, msg);
      } catch {
        /* ignore malformed */
      }
    });
    client.on('error', (err) => {
      this.log.warn({ err: err.message }, 'realtime listener error');
      this.scheduleReconnect(client);
    });
    client.on('end', () => this.scheduleReconnect(client));
    try {
      await client.connect();
      await client.query(`LISTEN ${CHANNEL}`);
      this.client = client;
      this.retry = 0;
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, 'realtime listener failed to connect');
      this.scheduleReconnect(client);
    }
  }

  private scheduleReconnect(client: pg.Client): void {
    if (this.stopped || (this.client !== client && this.client !== null)) return;
    this.client = null;
    client.removeAllListeners();
    client.end().catch(() => undefined);
    const delay = Math.min(30_000, 500 * 2 ** this.retry++);
    setTimeout(() => {
      if (!this.stopped) void this.connect();
    }, delay).unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const c = this.client;
    this.client = null;
    if (c) {
      c.removeAllListeners();
      await c.end().catch(() => undefined);
    }
  }
}
