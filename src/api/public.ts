import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { verifyInbound } from '../lib/crypto.js';
import { newId } from '../lib/ids.js';
import type { RealtimeMessage } from '../lib/realtime.js';
import { eventsIngested, ingestRejected, registry } from '../metrics.js';
import { ingestEvent } from '../services/events.js';
import { deriveEventType } from '../services/routing.js';
import type { SourceRow } from '../types.js';
import type { AppContext } from './context.js';
import { HttpError } from './errors.js';

const DROP_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer', 'cookie', 'cdn-loop']);
const REDACT_HEADERS = new Set(['authorization', 'proxy-authorization']);

function cleanHeaders(raw: FastifyRequest['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.toLowerCase();
    if (v === undefined || DROP_HEADERS.has(key) || key.startsWith('cf-')) continue;
    const val = Array.isArray(v) ? v.join(', ') : String(v);
    out[key] = REDACT_HEADERS.has(key) ? `${val.split(' ')[0]} <redacted>` : val.slice(0, 4096);
  }
  return out;
}

function parseBody(raw: string, contentType: string): unknown {
  if (!raw) return null;
  const ct = contentType.toLowerCase();
  if (ct.includes('json') || (!ct && /^\s*[[{]/.test(raw))) {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (ct.includes('application/x-www-form-urlencoded')) {
    const obj: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(raw)) obj[k] = v;
    // Some providers (e.g. older Slack/Twilio style) send JSON inside a `payload` form field.
    if (typeof obj.payload === 'string') {
      try {
        return { ...obj, payload: JSON.parse(obj.payload) };
      } catch {
        /* keep as string */
      }
    }
    return obj;
  }
  return null;
}

export async function publicRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db, config } = ctx;
  const sourceCache = new Map<string, { source: SourceRow | null; at: number }>();

  const findSource = async (slug: string): Promise<SourceRow | null> => {
    const hit = sourceCache.get(slug);
    if (hit && Date.now() - hit.at < 5_000) return hit.source;
    const { rows } = await db.query<SourceRow>('SELECT * FROM sources WHERE slug=$1', [slug]);
    if (sourceCache.size > 10_000) sourceCache.clear();
    sourceCache.set(slug, { source: rows[0] ?? null, at: Date.now() });
    return rows[0] ?? null;
  };

  // ------------------------------------------------------------------ ingest
  await app.register(async (ingest) => {
    // Keep the exact bytes: signatures are computed over the raw body.
    ingest.removeAllContentTypeParsers();
    ingest.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: config.MAX_BODY_BYTES }, (_req, body, done) => done(null, body));

    const handler = async (req: FastifyRequest<{ Params: { slug: string; '*'?: string } }>, reply: FastifyReply) => {
      const source = await findSource(req.params.slug);
      if (!source || !source.enabled) {
        ingestRejected.inc({ reason: source ? 'disabled' : 'unknown_source' });
        throw new HttpError(404, 'unknown_source', 'No active source at this URL');
      }
      const query = req.query as Record<string, string>;
      // Meta / WhatsApp / Instagram style subscription handshake.
      if (req.method === 'GET' && query['hub.mode'] === 'subscribe' && query['hub.challenge']) {
        return reply.type('text/plain').send(query['hub.challenge']);
      }

      const rawBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const raw = rawBuf.toString('utf8');
      const headers = cleanHeaders(req.headers);
      const contentType = (req.headers['content-type'] ?? '').split(';')[0]!.trim();
      const payload = parseBody(raw, contentType);
      const lowerHeaders = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v[0] : v]));
      const verified = verifyInbound(source.verification, lowerHeaders as Record<string, string | undefined>, raw);

      // Slack Events API URL verification handshake.
      if (payload && typeof payload === 'object' && (payload as Record<string, unknown>).type === 'url_verification' && verified !== false) {
        return reply.send({ challenge: (payload as Record<string, unknown>).challenge });
      }

      const subPath = req.params['*'] ? `/${req.params['*']}` : '/';
      const idem = (req.headers['idempotency-key'] as string | undefined) ?? (req.headers['x-github-delivery'] as string | undefined) ?? null;

      if (verified === false) {
        ingestRejected.inc({ reason: 'bad_signature' });
        // Recorded (so it shows up in the inspector) but never delivered.
        await db.query(
          `INSERT INTO events (id, project_id, source_id, event_type, payload, raw_body, content_type, method, path, query, headers, ip, verified, size_bytes)
           SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,false,$13`,
          [
            newId('evt'),
            source.project_id,
            source.id,
            deriveEventType(payload, headers, source.event_type_path),
            payload === null ? null : JSON.stringify(payload),
            raw,
            contentType || null,
            req.method,
            subPath,
            JSON.stringify(query),
            JSON.stringify(headers),
            req.ip,
            rawBuf.length,
          ],
        );
        throw new HttpError(401, 'invalid_signature', 'Webhook signature verification failed');
      }

      const result = await ingestEvent(db, {
        project_id: source.project_id,
        source_id: source.id,
        event_type: deriveEventType(payload, headers, source.event_type_path),
        payload,
        raw_body: raw,
        content_type: contentType || null,
        method: req.method,
        path: subPath,
        query,
        headers,
        ip: req.ip,
        idempotency_key: idem ? `${source.id}:${idem}`.slice(0, 200) : null,
        verified,
      });
      eventsIngested.inc({ origin: 'source' });
      if (result.deliveries > 0) ctx.nudgeWorker?.();

      reply.code(source.response_status).header('x-hookforge-event-id', result.event.id);
      if (source.response_body !== null) return reply.type(source.response_content_type).send(source.response_body);
      return reply.send({ ok: true, event_id: result.event.id, duplicate: result.duplicate });
    };

    const routeConfig = { config: { rateLimit: { max: config.INGEST_RATE_LIMIT_PER_MIN, timeWindow: '1 minute' } }, schema: { hide: true } };
    ingest.all('/in/:slug', routeConfig, handler);
    ingest.all('/in/:slug/*', routeConfig, handler);
  });

  // ------------------------------------------------------------------ live stream (SSE)
  app.get<{ Querystring: { ticket?: string } }>('/api/v1/stream', { schema: { hide: true } }, async (req, reply) => {
    const project = req.query.ticket ? await ctx.auth.redeemTicket(req.query.ticket) : null;
    if (!project) throw new HttpError(401, 'unauthorized', 'Invalid or expired stream ticket');
    if (!ctx.bus) throw new HttpError(503, 'unavailable', 'Realtime is not enabled on this instance');
    const bus = ctx.bus;
    reply.hijack();
    reply.raw.writeHead(200, {
      // Exact value matters: some proxies (e.g. cloudflared) only stream this precise content type.
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    // A ~2 KB comment up front pushes the first event through proxies that buffer small responses.
    reply.raw.write(`:${' '.repeat(2048)}\n\nretry: 3000\nevent: ready\ndata: {"project_id":"${project.id}"}\n\n`);
    const onMsg = (msg: RealtimeMessage) => reply.raw.write(`event: ${msg.kind}\ndata: ${JSON.stringify(msg)}\n\n`);
    bus.on(`project:${project.id}`, onMsg);
    const heartbeat = setInterval(() => reply.raw.write(': ping\n\n'), 15_000);
    const cleanup = () => {
      clearInterval(heartbeat);
      bus.off(`project:${project.id}`, onMsg);
    };
    req.raw.on('close', cleanup);
    reply.raw.on('error', cleanup);
  });

  // ------------------------------------------------------------------ mock receiver
  // A built-in endpoint to point destinations at while testing: /mock/ok, /mock/fail, /mock/flaky, /mock/slow, /mock/ratelimit, /mock/echo
  await app.register(async (mock) => {
    mock.removeAllContentTypeParsers();
    mock.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 256 * 1024 }, (_req, body, done) => done(null, body));
    mock.all<{ Params: { behavior: string } }>(
      '/mock/:behavior',
      { config: { rateLimit: { max: 300, timeWindow: '1 minute' } }, schema: { hide: true } },
      async (req, reply) => {
        const b = req.params.behavior;
        switch (b) {
          case 'ok':
            return { ok: true };
          case 'fail':
            return reply.code(500).send({ ok: false, error: 'mock failure' });
          case 'flaky':
            return Math.random() < 0.5 ? reply.code(503).send({ ok: false, error: 'flaky: try again' }) : { ok: true };
          case 'slow':
            await new Promise((r) => setTimeout(r, 3000));
            return { ok: true, slow: true };
          case 'ratelimit':
            return reply.code(429).header('retry-after', '10').send({ ok: false, error: 'slow down' });
          case 'echo':
            return { method: req.method, headers: req.headers, body: req.body ?? null };
          default:
            throw new HttpError(404, 'not_found', 'Unknown mock behavior. Try ok, fail, flaky, slow, ratelimit or echo.');
        }
      },
    );
  });

  // ------------------------------------------------------------------ ops
  app.get('/healthz', { schema: { hide: true }, logLevel: 'warn' }, async () => ({ status: 'ok' }));
  app.get('/readyz', { schema: { hide: true }, logLevel: 'warn' }, async (_req, reply) => {
    try {
      await db.query('SELECT 1');
      return { status: 'ready' };
    } catch {
      return reply.code(503).send({ status: 'unavailable' });
    }
  });
  app.get('/metrics', { schema: { hide: true }, logLevel: 'warn' }, async (req, reply) => {
    if (config.METRICS_TOKEN && req.headers.authorization !== `Bearer ${config.METRICS_TOKEN}`) {
      throw new HttpError(401, 'unauthorized', 'Metrics require a token');
    }
    reply.type(registry.contentType);
    return registry.metrics();
  });
}
