import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTransaction } from '../db/pool.js';
import { generateApiKey, generateSigningSecret } from '../lib/crypto.js';
import { newId, newSlug } from '../lib/ids.js';
import { publish } from '../lib/realtime.js';
import { UnsafeUrlError, validateDestinationUrl } from '../lib/ssrf.js';
import { eventsIngested } from '../metrics.js';
import { fanOut, ingestEvent } from '../services/events.js';
import type { AttemptRow, DeliveryRow, DestinationRow, EventRow, ProjectRow, SourceRow } from '../types.js';
import { type AppContext, baseUrl } from './context.js';
import { badRequest, HttpError, notFound } from './errors.js';
import * as S from './schemas.js';
import { presentAttempt, presentDelivery, presentDestination, presentEvent, presentProject, presentSource } from './serialize.js';

type Params = { id: string };

function doc(tags: string, summary: string, body?: z.ZodType) {
  return { schema: { tags: [tags], summary, security: [{ bearerAuth: [] }], ...(body ? { body: z.toJSONSchema(body, { io: 'input', unrepresentable: 'any' }) } : {}) } };
}

function page<T extends { id: string }>(rows: T[], limit: number) {
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  return { data, next_cursor: hasMore ? data[data.length - 1]!.id : null };
}

export async function managementRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db, config, auth } = ctx;

  const checkUrl = (url: string) => {
    try {
      validateDestinationUrl(url, config.BLOCK_PRIVATE_NETWORKS);
    } catch (e) {
      if (e instanceof UnsafeUrlError) throw badRequest(e.message);
      throw e;
    }
  };

  const findOwned = async <T>(table: string, id: string, req: FastifyRequest, what: string): Promise<T> => {
    const { rows } = await db.query(`SELECT * FROM ${table} WHERE id=$1 AND project_id=$2`, [id, req.project.id]);
    if (!rows[0]) throw notFound(what);
    return rows[0] as T;
  };

  // ------------------------------------------------------------------ projects (public signup)
  app.post(
    '/projects',
    {
      config: { rateLimit: { max: config.SIGNUP_RATE_LIMIT_PER_HOUR, timeWindow: '1 hour' } },
      schema: { tags: ['projects'], summary: 'Create a project and get its API key (shown once)', body: z.toJSONSchema(S.createProjectBody, { io: 'input' }) },
    },
    async (req, reply) => {
      if (!config.ALLOW_PUBLIC_SIGNUP) throw new HttpError(403, 'signup_disabled', 'Public project creation is disabled on this server');
      const body = S.createProjectBody.parse(req.body ?? {});
      const key = generateApiKey();
      const { rows } = await db.query<ProjectRow>('INSERT INTO projects (id, name, api_key_hash, api_key_prefix) VALUES ($1,$2,$3,$4) RETURNING *', [
        newId('prj'),
        body.name,
        key.hash,
        key.prefix,
      ]);
      reply.code(201);
      return { project: presentProject(rows[0]!), api_key: key.key };
    },
  );

  // Everything below requires an API key.
  await app.register(async (r) => {
    r.addHook('onRequest', async (req) => auth.authenticate(req));

    r.get('/project', doc('projects', 'Current project'), async (req) => presentProject(req.project));

    r.post('/project/rotate-key', doc('projects', 'Rotate the API key (old key stops working)'), async (req) => {
      const key = generateApiKey();
      await db.query('UPDATE projects SET api_key_hash=$2, api_key_prefix=$3 WHERE id=$1', [req.project.id, key.hash, key.prefix]);
      auth.invalidate(req.project.api_key_hash);
      return { api_key: key.key };
    });

    r.delete('/project', doc('projects', 'Delete the project and all its data'), async (req, reply) => {
      await db.query('DELETE FROM projects WHERE id=$1', [req.project.id]);
      auth.invalidate(req.project.api_key_hash);
      reply.code(204);
    });

    // ---------------------------------------------------------------- sources
    r.get('/sources', doc('sources', 'List sources'), async (req) => {
      const { rows } = await db.query<SourceRow>('SELECT * FROM sources WHERE project_id=$1 ORDER BY created_at DESC', [req.project.id]);
      return { data: rows.map((s) => presentSource(s, baseUrl(ctx, req))) };
    });

    r.post('/sources', doc('sources', 'Create a source (an inbound webhook URL)', S.createSourceBody), async (req, reply) => {
      const b = S.createSourceBody.parse(req.body);
      const count = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM sources WHERE project_id=$1', [req.project.id]);
      if ((count.rows[0]?.n ?? 0) >= 100) throw new HttpError(422, 'limit_reached', 'A project can have at most 100 sources');
      const { rows } = await db.query<SourceRow>(
        `INSERT INTO sources (id, project_id, name, slug, enabled, verification, event_type_path, response_status, response_body, response_content_type)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [
          newId('src'),
          req.project.id,
          b.name,
          newSlug(),
          b.enabled,
          JSON.stringify(b.verification),
          b.event_type_path ?? null,
          b.response?.status ?? 202,
          b.response?.body ?? null,
          b.response?.content_type ?? 'application/json',
        ],
      );
      reply.code(201);
      return presentSource(rows[0]!, baseUrl(ctx, req));
    });

    r.get<{ Params: Params }>('/sources/:id', doc('sources', 'Get a source'), async (req) =>
      presentSource(await findOwned<SourceRow>('sources', req.params.id, req, 'source'), baseUrl(ctx, req)),
    );

    r.patch<{ Params: Params }>('/sources/:id', doc('sources', 'Update a source', S.updateSourceBody), async (req) => {
      const cur = await findOwned<SourceRow>('sources', req.params.id, req, 'source');
      const b = S.updateSourceBody.parse(req.body);
      const { rows } = await db.query<SourceRow>(
        `UPDATE sources SET name=$2, enabled=$3, verification=$4, event_type_path=$5, response_status=$6, response_body=$7, response_content_type=$8, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [
          cur.id,
          b.name ?? cur.name,
          b.enabled ?? cur.enabled,
          JSON.stringify(b.verification ?? cur.verification),
          b.event_type_path === undefined ? cur.event_type_path : b.event_type_path,
          b.response?.status ?? cur.response_status,
          b.response?.body === undefined ? cur.response_body : b.response.body,
          b.response?.content_type ?? cur.response_content_type,
        ],
      );
      return presentSource(rows[0]!, baseUrl(ctx, req));
    });

    r.delete<{ Params: Params }>('/sources/:id', doc('sources', 'Delete a source'), async (req, reply) => {
      await findOwned('sources', req.params.id, req, 'source');
      await db.query('DELETE FROM sources WHERE id=$1', [req.params.id]);
      reply.code(204);
    });

    // ---------------------------------------------------------------- destinations
    r.get('/destinations', doc('destinations', 'List destinations'), async (req) => {
      const { rows } = await db.query<DestinationRow>('SELECT * FROM destinations WHERE project_id=$1 ORDER BY created_at DESC', [req.project.id]);
      return { data: rows.map((d) => presentDestination(d)) };
    });

    r.post('/destinations', doc('destinations', 'Create a destination (where events are delivered)', S.createDestinationBody), async (req, reply) => {
      const b = S.createDestinationBody.parse(req.body);
      checkUrl(b.url);
      const count = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM destinations WHERE project_id=$1', [req.project.id]);
      if ((count.rows[0]?.n ?? 0) >= 100) throw new HttpError(422, 'limit_reached', 'A project can have at most 100 destinations');
      const { rows } = await db.query<DestinationRow>(
        `INSERT INTO destinations (id, project_id, name, url, secret, enabled, source_ids, event_types, filter, headers, timeout_ms, max_attempts, rate_limit_per_sec)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [
          newId('dst'),
          req.project.id,
          b.name,
          b.url,
          b.secret ?? generateSigningSecret(),
          b.enabled,
          b.source_ids,
          b.event_types,
          b.filter ? JSON.stringify(b.filter) : null,
          JSON.stringify(b.headers),
          b.timeout_ms,
          b.max_attempts,
          b.rate_limit_per_sec ?? null,
        ],
      );
      reply.code(201);
      return presentDestination(rows[0]!, true);
    });

    r.get<{ Params: Params }>('/destinations/:id', doc('destinations', 'Get a destination'), async (req) =>
      presentDestination(await findOwned<DestinationRow>('destinations', req.params.id, req, 'destination')),
    );

    r.get<{ Params: Params }>('/destinations/:id/secret', doc('destinations', 'Reveal the signing secret'), async (req) => {
      const d = await findOwned<DestinationRow>('destinations', req.params.id, req, 'destination');
      return { secret: d.secret };
    });

    r.patch<{ Params: Params }>('/destinations/:id', doc('destinations', 'Update a destination', S.updateDestinationBody), async (req) => {
      const cur = await findOwned<DestinationRow>('destinations', req.params.id, req, 'destination');
      const b = S.updateDestinationBody.parse(req.body);
      if (b.url) checkUrl(b.url);
      const { rows } = await db.query<DestinationRow>(
        `UPDATE destinations SET name=$2, url=$3, enabled=$4, source_ids=$5, event_types=$6, filter=$7, headers=$8, timeout_ms=$9,
                max_attempts=$10, rate_limit_per_sec=$11, updated_at=now()
         WHERE id=$1 RETURNING *`,
        [
          cur.id,
          b.name ?? cur.name,
          b.url ?? cur.url,
          b.enabled ?? cur.enabled,
          b.source_ids ?? cur.source_ids,
          b.event_types ?? cur.event_types,
          b.filter === undefined ? (cur.filter ? JSON.stringify(cur.filter) : null) : b.filter ? JSON.stringify(b.filter) : null,
          JSON.stringify(b.headers ?? cur.headers),
          b.timeout_ms ?? cur.timeout_ms,
          b.max_attempts ?? cur.max_attempts,
          b.rate_limit_per_sec === undefined ? cur.rate_limit_per_sec : b.rate_limit_per_sec,
        ],
      );
      return presentDestination(rows[0]!);
    });

    r.delete<{ Params: Params }>('/destinations/:id', doc('destinations', 'Delete a destination'), async (req, reply) => {
      await findOwned('destinations', req.params.id, req, 'destination');
      await db.query('DELETE FROM destinations WHERE id=$1', [req.params.id]);
      reply.code(204);
    });

    r.post<{ Params: Params }>('/destinations/:id/rotate-secret', doc('destinations', 'Rotate the signing secret'), async (req) => {
      await findOwned('destinations', req.params.id, req, 'destination');
      const secret = generateSigningSecret();
      await db.query('UPDATE destinations SET secret=$2, updated_at=now() WHERE id=$1', [req.params.id, secret]);
      return { secret };
    });

    r.post<{ Params: Params }>('/destinations/:id/reset-circuit', doc('destinations', 'Close the circuit breaker now'), async (req) => {
      await findOwned('destinations', req.params.id, req, 'destination');
      const { rows } = await db.query<DestinationRow>(
        'UPDATE destinations SET consecutive_failures=0, circuit_open_until=NULL, updated_at=now() WHERE id=$1 RETURNING *',
        [req.params.id],
      );
      await db.query(`UPDATE deliveries SET next_attempt_at=now() WHERE destination_id=$1 AND status='pending'`, [req.params.id]);
      ctx.nudgeWorker?.();
      return presentDestination(rows[0]!);
    });

    r.post<{ Params: Params }>('/destinations/:id/recover', doc('destinations', 'Retry every dead delivery for this destination'), async (req) => {
      await findOwned('destinations', req.params.id, req, 'destination');
      const res = await db.query(
        `UPDATE deliveries SET status='pending', next_attempt_at=now(), attempts=0, completed_at=NULL, updated_at=now()
         WHERE destination_id=$1 AND status='dead'`,
        [req.params.id],
      );
      if (res.rowCount) await publish(db, { kind: 'delivery.created', project_id: req.project.id, id: req.params.id, count: res.rowCount });
      ctx.nudgeWorker?.();
      return { requeued: res.rowCount ?? 0 };
    });

    r.post<{ Params: Params }>('/destinations/:id/test', doc('destinations', 'Send a test event to this destination'), async (req, reply) => {
      const d = await findOwned<DestinationRow>('destinations', req.params.id, req, 'destination');
      const payload = { type: 'hookforge.test', message: 'Hello from HookForge! If you can read this, your endpoint works.', sent_at: new Date().toISOString() };
      const result = await withTransaction(db, async (tx) => {
        const { rows } = await tx.query<EventRow>(
          `INSERT INTO events (id, project_id, event_type, payload, raw_body, content_type, size_bytes) VALUES ($1,$2,$3,$4,$5,'application/json',$6) RETURNING *`,
          [newId('evt'), req.project.id, 'hookforge.test', JSON.stringify(payload), JSON.stringify(payload), Buffer.byteLength(JSON.stringify(payload))],
        );
        const ids = await fanOut(tx, rows[0]!, d.id);
        await publish(tx, { kind: 'event.received', project_id: req.project.id, id: rows[0]!.id, event_type: 'hookforge.test', deliveries: ids.length });
        await publish(tx, { kind: 'delivery.created', project_id: req.project.id, id: ids[0]!, count: 1 });
        return { event_id: rows[0]!.id, delivery_id: ids[0]! };
      });
      ctx.nudgeWorker?.();
      reply.code(202);
      return result;
    });

    // ---------------------------------------------------------------- events
    r.get('/events', doc('events', 'List events (newest first)'), async (req) => {
      const q = S.eventsQuery.parse(req.query);
      const params: unknown[] = [req.project.id];
      let where = 'project_id=$1';
      if (q.source_id) where += ` AND source_id=$${params.push(q.source_id)}`;
      if (q.event_type) where += ` AND event_type=$${params.push(q.event_type)}`;
      if (q.cursor) where += ` AND id < $${params.push(q.cursor)}`;
      const { rows } = await db.query<EventRow>(
        `SELECT id, project_id, source_id, event_type, NULL::jsonb AS payload, NULL AS raw_body, content_type, method, path, '{}'::jsonb AS query,
                '{}'::jsonb AS headers, ip, idempotency_key, verified, size_bytes, received_at
         FROM events WHERE ${where} ORDER BY id DESC LIMIT $${params.push(q.limit + 1)}`,
        params,
      );
      const p = page(rows, q.limit);
      return { data: p.data.map((e) => presentEvent(e)), next_cursor: p.next_cursor };
    });

    r.post('/events', doc('events', 'Publish an event to all matching destinations', S.publishEventBody), async (req, reply) => {
      const b = S.publishEventBody.parse(req.body);
      const idem = b.idempotency_key ?? (req.headers['idempotency-key'] as string | undefined) ?? null;
      const envelope = { type: b.event_type, timestamp: new Date().toISOString(), data: b.payload ?? null };
      const raw = JSON.stringify(envelope);
      if (Buffer.byteLength(raw) > config.MAX_BODY_BYTES) throw new HttpError(413, 'payload_too_large', 'Event is too large');
      let result;
      if (b.destination_ids?.length) {
        // Targeted publish: same as ingest but only to the named destinations.
        result = await withTransaction(db, async (tx) => {
          const { rows } = await tx.query<EventRow>(
            `INSERT INTO events (id, project_id, event_type, payload, raw_body, content_type, idempotency_key, size_bytes)
             VALUES ($1,$2,$3,$4,$5,'application/json',$6,$7)
             ON CONFLICT (project_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING *`,
            [newId('evt'), req.project.id, b.event_type, JSON.stringify(b.payload ?? null), raw, idem, Buffer.byteLength(raw)],
          );
          if (!rows[0]) {
            const ex = await tx.query<EventRow>('SELECT * FROM events WHERE project_id=$1 AND idempotency_key=$2', [req.project.id, idem]);
            return { event: ex.rows[0]!, deliveries: 0, duplicate: true };
          }
          const owned = await tx.query<{ id: string }>('SELECT id FROM destinations WHERE project_id=$1 AND id = ANY($2)', [req.project.id, b.destination_ids]);
          let n = 0;
          for (const d of owned.rows) n += (await fanOut(tx, rows[0], d.id)).length;
          await publish(tx, { kind: 'event.received', project_id: req.project.id, id: rows[0].id, event_type: b.event_type, deliveries: n });
          if (n) await publish(tx, { kind: 'delivery.created', project_id: req.project.id, id: rows[0].id, count: n });
          return { event: rows[0], deliveries: n, duplicate: false };
        });
      } else {
        result = await ingestEvent(db, {
          project_id: req.project.id,
          source_id: null,
          event_type: b.event_type,
          payload: b.payload ?? null,
          raw_body: raw,
          content_type: 'application/json',
          idempotency_key: idem,
          ip: req.ip,
        });
      }
      eventsIngested.inc({ origin: 'api' });
      ctx.nudgeWorker?.();
      reply.code(result.duplicate ? 200 : 202);
      return { event: presentEvent(result.event), deliveries: result.deliveries, duplicate: result.duplicate };
    });

    r.get<{ Params: Params }>('/events/:id', doc('events', 'Get an event with its payload and deliveries'), async (req) => {
      const e = await findOwned<EventRow>('events', req.params.id, req, 'event');
      const { rows } = await db.query<DeliveryRow>('SELECT * FROM deliveries WHERE event_id=$1 ORDER BY created_at', [e.id]);
      return { ...presentEvent(e, true), deliveries: rows.map(presentDelivery) };
    });

    r.post<{ Params: Params }>('/events/:id/replay', doc('events', 'Replay an event (to all matching destinations, or one)', S.replayBody), async (req, reply) => {
      const e = await findOwned<EventRow>('events', req.params.id, req, 'event');
      const b = S.replayBody.parse(req.body ?? {});
      if (b.destination_id) await findOwned('destinations', b.destination_id, req, 'destination');
      const ids = await withTransaction(db, async (tx) => {
        const created = await fanOut(tx, e, b.destination_id);
        if (created.length) await publish(tx, { kind: 'delivery.created', project_id: e.project_id, id: created[0]!, count: created.length });
        return created;
      });
      ctx.nudgeWorker?.();
      reply.code(202);
      return { deliveries: ids };
    });

    // ---------------------------------------------------------------- deliveries
    r.get('/deliveries', doc('deliveries', 'List deliveries (newest first)'), async (req) => {
      const q = S.deliveriesQuery.parse(req.query);
      const params: unknown[] = [req.project.id];
      let where = 'project_id=$1';
      if (q.status) where += ` AND status=$${params.push(q.status)}`;
      if (q.destination_id) where += ` AND destination_id=$${params.push(q.destination_id)}`;
      if (q.event_id) where += ` AND event_id=$${params.push(q.event_id)}`;
      if (q.cursor) where += ` AND id < $${params.push(q.cursor)}`;
      const { rows } = await db.query<DeliveryRow>(`SELECT * FROM deliveries WHERE ${where} ORDER BY id DESC LIMIT $${params.push(q.limit + 1)}`, params);
      const p = page(rows, q.limit);
      return { data: p.data.map(presentDelivery), next_cursor: p.next_cursor };
    });

    r.get<{ Params: Params }>('/deliveries/:id', doc('deliveries', 'Get a delivery with every attempt'), async (req) => {
      const d = await findOwned<DeliveryRow>('deliveries', req.params.id, req, 'delivery');
      const { rows } = await db.query<AttemptRow>('SELECT * FROM delivery_attempts WHERE delivery_id=$1 ORDER BY attempt_no', [d.id]);
      return { ...presentDelivery(d), attempts: rows.map(presentAttempt) };
    });

    r.post<{ Params: Params }>('/deliveries/:id/retry', doc('deliveries', 'Retry a delivery now'), async (req, reply) => {
      const d = await findOwned<DeliveryRow>('deliveries', req.params.id, req, 'delivery');
      if (d.status === 'processing') throw new HttpError(409, 'in_progress', 'Delivery is being attempted right now');
      const { rows } = await db.query<DeliveryRow>(
        `UPDATE deliveries SET status='pending', next_attempt_at=now(), completed_at=NULL,
                max_attempts = GREATEST(max_attempts, attempts + 1), updated_at=now()
         WHERE id=$1 RETURNING *`,
        [d.id],
      );
      await publish(db, { kind: 'delivery.created', project_id: d.project_id, id: d.id, count: 1 });
      ctx.nudgeWorker?.();
      reply.code(202);
      return presentDelivery(rows[0]!);
    });

    r.post<{ Params: Params }>('/deliveries/:id/cancel', doc('deliveries', 'Cancel a pending delivery'), async (req) => {
      const d = await findOwned<DeliveryRow>('deliveries', req.params.id, req, 'delivery');
      if (d.status !== 'pending') throw new HttpError(409, 'not_pending', `Only pending deliveries can be cancelled (status is ${d.status})`);
      const { rows } = await db.query<DeliveryRow>(
        `UPDATE deliveries SET status='cancelled', completed_at=now(), updated_at=now() WHERE id=$1 AND status='pending' RETURNING *`,
        [d.id],
      );
      if (!rows[0]) throw new HttpError(409, 'not_pending', 'Delivery changed state; try again');
      return presentDelivery(rows[0]);
    });

    // ---------------------------------------------------------------- stats
    r.get('/stats', doc('stats', 'Last 24h overview for the dashboard'), async (req) => {
      const pid = req.project.id;
      const [totals, series, statuses, latency, sources, dests] = await Promise.all([
        db.query<{ events: number; bytes: number }>(
          `SELECT count(*)::int AS events, coalesce(sum(size_bytes),0)::bigint AS bytes FROM events WHERE project_id=$1 AND received_at > now() - interval '24 hours'`,
          [pid],
        ),
        db.query<{ bucket: number; events: number }>(
          `SELECT (floor(extract(epoch FROM received_at) / 3600) * 3600)::bigint AS bucket, count(*)::int AS events FROM events
           WHERE project_id=$1 AND received_at > now() - interval '24 hours' GROUP BY 1 ORDER BY 1`,
          [pid],
        ),
        db.query<{ status: string; n: number }>(
          `SELECT status, count(*)::int AS n FROM deliveries WHERE project_id=$1 AND created_at > now() - interval '24 hours' GROUP BY 1`,
          [pid],
        ),
        db.query<{ p50: number | null; p95: number | null }>(
          `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY last_duration_ms) AS p50,
                  percentile_cont(0.95) WITHIN GROUP (ORDER BY last_duration_ms) AS p95
           FROM deliveries WHERE project_id=$1 AND status='succeeded' AND completed_at > now() - interval '24 hours'`,
          [pid],
        ),
        db.query<{ n: number }>('SELECT count(*)::int AS n FROM sources WHERE project_id=$1', [pid]),
        db.query<{ n: number }>('SELECT count(*)::int AS n FROM destinations WHERE project_id=$1', [pid]),
      ]);
      const byStatus = Object.fromEntries(statuses.rows.map((r) => [r.status, r.n]));
      const done = (byStatus.succeeded ?? 0) + (byStatus.dead ?? 0);
      const hourNow = Math.floor(Date.now() / 3600_000) * 3600_000;
      const map = new Map(series.rows.map((r) => [Number(r.bucket) * 1000, r.events]));
      const hourly = Array.from({ length: 24 }, (_, i) => {
        const t = hourNow - (23 - i) * 3600_000;
        return { hour: new Date(t).toISOString(), events: map.get(t) ?? 0 };
      });
      return {
        window: '24h',
        events: totals.rows[0]?.events ?? 0,
        bytes: Number(totals.rows[0]?.bytes ?? 0),
        deliveries: byStatus,
        success_rate: done ? (byStatus.succeeded ?? 0) / done : null,
        latency_ms: { p50: latency.rows[0]?.p50 ?? null, p95: latency.rows[0]?.p95 ?? null },
        sources: sources.rows[0]?.n ?? 0,
        destinations: dests.rows[0]?.n ?? 0,
        hourly,
      };
    });

    // ---------------------------------------------------------------- realtime
    r.post('/stream/ticket', doc('stream', 'Get a short-lived ticket for the SSE stream'), async (req) => ({
      ticket: auth.issueTicket(req.project),
      expires_in: 60,
    }));
  });
}
