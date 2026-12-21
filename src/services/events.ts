import type pg from 'pg';
import { type Db, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { publish } from '../lib/realtime.js';
import type { DestinationRow, EventRow } from '../types.js';
import { destinationAccepts } from './routing.js';

export interface NewEvent {
  project_id: string;
  source_id: string | null;
  event_type: string | null;
  payload: unknown;
  raw_body: string | null;
  content_type: string | null;
  method?: string;
  path?: string | null;
  query?: Record<string, unknown>;
  headers?: Record<string, string>;
  ip?: string | null;
  idempotency_key?: string | null;
  verified?: boolean | null;
}

export interface IngestResult {
  event: EventRow;
  deliveries: number;
  duplicate: boolean;
}

/**
 * Stores an event and fans it out into one delivery per matching destination, atomically.
 * With an idempotency key, a repeat of the same key returns the original event and creates nothing.
 */
export async function ingestEvent(db: Db, input: NewEvent): Promise<IngestResult> {
  const result = await withTransaction(db, async (tx) => {
    const id = newId('evt');
    const rawBody = input.raw_body ?? null;
    const inserted = await tx.query<EventRow>(
      `INSERT INTO events (id, project_id, source_id, event_type, payload, raw_body, content_type, method, path, query, headers, ip, idempotency_key, verified, size_bytes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (project_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING *`,
      [
        id,
        input.project_id,
        input.source_id,
        input.event_type,
        input.payload === undefined ? null : JSON.stringify(input.payload),
        rawBody,
        input.content_type,
        input.method ?? 'POST',
        input.path ?? null,
        JSON.stringify(input.query ?? {}),
        JSON.stringify(input.headers ?? {}),
        input.ip ?? null,
        input.idempotency_key ?? null,
        input.verified ?? null,
        rawBody ? Buffer.byteLength(rawBody) : 0,
      ],
    );
    if (inserted.rowCount === 0) {
      const existing = await tx.query<EventRow>('SELECT * FROM events WHERE project_id=$1 AND idempotency_key=$2', [input.project_id, input.idempotency_key]);
      return { event: existing.rows[0]!, deliveries: 0, duplicate: true, created: [] as string[] };
    }
    const event = inserted.rows[0]!;
    const created = await fanOut(tx, event);
    await publish(tx, {
      kind: 'event.received',
      project_id: event.project_id,
      id: event.id,
      source_id: event.source_id,
      event_type: event.event_type,
      method: event.method,
      size_bytes: event.size_bytes,
      verified: event.verified,
      deliveries: created.length,
      received_at: event.received_at,
    });
    if (created.length > 0) await publish(tx, { kind: 'delivery.created', project_id: event.project_id, id: created[0]!, count: created.length });
    return { event, deliveries: created.length, duplicate: false, created };
  });
  return { event: result.event, deliveries: result.deliveries, duplicate: result.duplicate };
}

/** Creates deliveries for every destination that accepts the event. Returns the new delivery ids. */
export async function fanOut(tx: pg.PoolClient | Db, event: EventRow, onlyDestinationId?: string): Promise<string[]> {
  const dests = await tx.query<DestinationRow>(
    onlyDestinationId
      ? 'SELECT * FROM destinations WHERE project_id=$1 AND id=$2'
      : 'SELECT * FROM destinations WHERE project_id=$1 AND enabled = true',
    onlyDestinationId ? [event.project_id, onlyDestinationId] : [event.project_id],
  );
  const routable = {
    source_id: event.source_id,
    event_type: event.event_type,
    payload: event.payload,
    headers: event.headers,
    query: event.query,
    method: event.method,
  };
  const matching = onlyDestinationId ? dests.rows : dests.rows.filter((d) => destinationAccepts(d, routable));
  if (matching.length === 0) return [];
  const ids = matching.map(() => newId('dlv'));
  await tx.query(
    `INSERT INTO deliveries (id, project_id, event_id, destination_id, max_attempts)
     SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::int[])`,
    [ids, matching.map(() => event.project_id), matching.map(() => event.id), matching.map((d) => d.id), matching.map((d) => d.max_attempts)],
  );
  return ids;
}
