import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Authenticator } from '../src/api/auth.js';
import { buildApp } from '../src/app.js';
import { type Config, loadConfig } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { createPool, type Db } from '../src/db/pool.js';
import { verifyStandardWebhook } from '../src/lib/crypto.js';
import { Maintenance } from '../src/worker/maintenance.js';
import { DeliveryWorker } from '../src/worker/worker.js';

const BASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:54329/postgres';
const TEST_DB = 'hookforge_test';

// ------------------------------------------------------------------ a fake receiver we can program
interface Received {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}
const received: Received[] = [];
let plan: number[] = []; // status codes to return, in order; default 200
const receiver = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    received.push({ path: req.url ?? '/', headers: req.headers, body });
    const status = plan.length ? plan.shift()! : 200;
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ status }));
  });
});

let db: Db;
let app: FastifyInstance;
let worker: DeliveryWorker;
let config: Config;
let receiverUrl: string;

async function waitFor<T>(fn: () => Promise<T | undefined | null | false>, timeoutMs = 8000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const inject = (method: string, url: string, key?: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.inject({
    method: method as 'GET',
    url,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    payload: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });

async function newProject(name = 'test'): Promise<string> {
  const r = await inject('POST', '/api/v1/projects', undefined, { name });
  expect(r.statusCode).toBe(201);
  return r.json().api_key as string;
}

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: BASE_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  const url = new URL(BASE_URL);
  url.pathname = `/${TEST_DB}`;

  config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: url.toString(),
    BLOCK_PRIVATE_NETWORKS: 'false',
    WORKER_POLL_MS: '50',
    CIRCUIT_FAILURE_THRESHOLD: '3',
    SIGNUP_RATE_LIMIT_PER_HOUR: '1000',
    API_RATE_LIMIT_PER_MIN: '10000',
  });
  db = createPool(config);
  await migrate(db);
  const log = pino({ level: 'silent' });
  worker = new DeliveryWorker(db, config, log);
  app = await buildApp({ db, config, auth: new Authenticator(db), bus: null, nudgeWorker: () => worker.nudge() }, log);
  await app.ready();
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  worker.start();
});

afterAll(async () => {
  await worker?.stop(1000);
  await app?.close();
  await db?.end();
  receiver.close();
});

beforeEach(() => {
  received.length = 0;
  plan = [];
});

describe('auth and tenancy', () => {
  it('requires an API key', async () => {
    expect((await inject('GET', '/api/v1/sources')).statusCode).toBe(401);
    expect((await inject('GET', '/api/v1/sources', 'hf_live_nope')).statusCode).toBe(401);
  });

  it('isolates projects from each other', async () => {
    const a = await newProject('a');
    const b = await newProject('b');
    const src = (await inject('POST', '/api/v1/sources', a, { name: 'mine' })).json();
    expect((await inject('GET', `/api/v1/sources/${src.id}`, a)).statusCode).toBe(200);
    expect((await inject('GET', `/api/v1/sources/${src.id}`, b)).statusCode).toBe(404);
    expect((await inject('DELETE', `/api/v1/sources/${src.id}`, b)).statusCode).toBe(404);
    expect((await inject('GET', '/api/v1/sources', b)).json().data).toHaveLength(0);
  });

  it('rotates keys', async () => {
    const k = await newProject();
    const r = await inject('POST', '/api/v1/project/rotate-key', k);
    const k2 = r.json().api_key;
    expect((await inject('GET', '/api/v1/project', k)).statusCode).toBe(401);
    expect((await inject('GET', '/api/v1/project', k2)).statusCode).toBe(200);
  });

  it('validates input with useful errors', async () => {
    const k = await newProject();
    const r = await inject('POST', '/api/v1/destinations', k, { name: '', url: 'not a url' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('validation_failed');
    const f = await inject('POST', '/api/v1/destinations', k, { name: 'x', url: 'https://example.com', filter: { a: { $where: '1' } } });
    expect(f.statusCode).toBe(400);
  });
});

describe('ingest → fan-out → signed delivery', () => {
  it('verifies, routes by type and filter, and signs deliveries', async () => {
    const k = await newProject();
    const src = (await inject('POST', '/api/v1/sources', k, { name: 'gh', verification: { type: 'github', secret: 'ghsecret' } })).json();
    const all = (await inject('POST', '/api/v1/destinations', k, { name: 'all', url: `${receiverUrl}/all` })).json();
    await inject('POST', '/api/v1/destinations', k, { name: 'pushes', url: `${receiverUrl}/push`, event_types: ['push'] });
    await inject('POST', '/api/v1/destinations', k, { name: 'main only', url: `${receiverUrl}/main`, filter: { 'payload.ref': 'refs/heads/main' } });
    await inject('POST', '/api/v1/destinations', k, { name: 'releases', url: `${receiverUrl}/rel`, event_types: ['release.*'] });

    const body = JSON.stringify({ ref: 'refs/heads/dev', commits: [] });
    const sig = `sha256=${createHmac('sha256', 'ghsecret').update(body).digest('hex')}`;
    const bad = await inject('POST', `/in/${src.slug}`, undefined, body, { 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=00' });
    expect(bad.statusCode).toBe(401);

    const ok = await inject('POST', `/in/${src.slug}/github`, undefined, body, { 'x-github-event': 'push', 'x-hub-signature-256': sig });
    expect(ok.statusCode).toBe(202);
    const eventId = ok.json().event_id;

    await waitFor(async () => received.length >= 2);
    await new Promise((r) => setTimeout(r, 200));
    expect(received.map((r) => r.path).sort()).toEqual(['/all', '/push']);

    const hit = received.find((r) => r.path === '/all')!;
    expect(hit.body).toBe(body); // forwarded byte-for-byte
    expect(hit.headers['webhook-id']).toBe(eventId);
    expect(hit.headers['x-hookforge-event-type']).toBe('push');
    expect(hit.headers['x-github-event']).toBe('push');
    const secret = (await inject('GET', `/api/v1/destinations/${all.id}/secret`, k)).json().secret;
    expect(verifyStandardWebhook(secret, hit.headers as Record<string, string>, hit.body)).toBe(true);

    const ev = (await inject('GET', `/api/v1/events/${eventId}`, k)).json();
    expect(ev.verified).toBe(true);
    expect(ev.path).toBe('/github');
    expect(ev.payload.ref).toBe('refs/heads/dev');
    expect(ev.deliveries).toHaveLength(2);

    // The bad-signature request was recorded but never delivered.
    const list = (await inject('GET', `/api/v1/events?source_id=${src.id}`, k)).json().data;
    expect(list.map((e: { verified: boolean }) => e.verified).sort()).toEqual([false, true]);
  });

  it('parses form bodies and answers verification handshakes', async () => {
    const k = await newProject();
    const src = (await inject('POST', '/api/v1/sources', k, { name: 'misc' })).json();
    const form = await app.inject({ method: 'POST', url: `/in/${src.slug}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'a=1&b=two' });
    const ev = (await inject('GET', `/api/v1/events/${form.json().event_id}`, k)).json();
    expect(ev.payload).toEqual({ a: '1', b: 'two' });

    const meta = await app.inject({ method: 'GET', url: `/in/${src.slug}?hub.mode=subscribe&hub.challenge=12345&hub.verify_token=x` });
    expect(meta.body).toBe('12345');
    const slack = await inject('POST', `/in/${src.slug}`, undefined, { type: 'url_verification', challenge: 'abc' });
    expect(slack.json()).toEqual({ challenge: 'abc' });
    expect((await app.inject({ method: 'POST', url: '/in/doesnotexist' })).statusCode).toBe(404);
  });
});

describe('retries, dead letters and recovery', () => {
  it('retries retryable failures and succeeds', async () => {
    const k = await newProject();
    await inject('POST', '/api/v1/destinations', k, { name: 'flaky', url: `${receiverUrl}/flaky`, max_attempts: 5 });
    plan = [500, 503];
    const pub = (await inject('POST', '/api/v1/events', k, { event_type: 'order.created', payload: { id: 1 } })).json();
    const getDelivery = async () => (await inject('GET', `/api/v1/deliveries?event_id=${pub.event.id}`, k)).json().data[0];
    for (let i = 0; i < 2; i++) {
      await waitFor(async () => {
        const d = await getDelivery();
        return d?.status === 'pending' && d.attempts === i + 1 && d;
      });
      // Skip the backoff wait.
      await db.query(`UPDATE deliveries SET next_attempt_at = now() WHERE event_id = $1`, [pub.event.id]);
      worker.nudge();
    }
    const done = await waitFor(async () => {
      const d = await getDelivery();
      return d?.status === 'succeeded' && d;
    });
    expect(done.attempts).toBe(3);
    const detail = (await inject('GET', `/api/v1/deliveries/${done.id}`, k)).json();
    expect(detail.attempts.map((a: { response_status: number }) => a.response_status)).toEqual([500, 503, 200]);
    // All three attempts carried the same webhook-id so the receiver can dedupe.
    expect(new Set(received.map((r) => r.headers['webhook-id'])).size).toBe(1);
  });

  it('does not retry permanent 4xx failures and can be recovered', async () => {
    const k = await newProject();
    const d = (await inject('POST', '/api/v1/destinations', k, { name: 'gone', url: `${receiverUrl}/gone` })).json();
    plan = [410];
    const pub = (await inject('POST', '/api/v1/events', k, { event_type: 'x', payload: {} })).json();
    const dead = await waitFor(async () => {
      const r = (await inject('GET', `/api/v1/deliveries?event_id=${pub.event.id}`, k)).json().data[0];
      return r?.status === 'dead' && r;
    });
    expect(dead.attempts).toBe(1);
    const rec = (await inject('POST', `/api/v1/destinations/${d.id}/recover`, k)).json();
    expect(rec.requeued).toBe(1);
    await waitFor(async () => (await inject('GET', `/api/v1/deliveries/${dead.id}`, k)).json().status === 'succeeded');
  });

  it('opens the circuit breaker after repeated failures', async () => {
    const k = await newProject();
    const d = (await inject('POST', '/api/v1/destinations', k, { name: 'down', url: `${receiverUrl}/down`, max_attempts: 1 })).json();
    plan = [500, 500, 500];
    for (let i = 0; i < 3; i++) await inject('POST', '/api/v1/events', k, { event_type: 'x', payload: { i } });
    await waitFor(async () => (await inject('GET', `/api/v1/deliveries?status=dead&destination_id=${d.id}`, k)).json().data.length === 3);
    const dest = (await inject('GET', `/api/v1/destinations/${d.id}`, k)).json();
    expect(dest.health.circuit).toBe('open');
    // While open, new deliveries wait instead of hammering the endpoint.
    const before = received.length;
    await inject('POST', '/api/v1/events', k, { event_type: 'x', payload: {} });
    await new Promise((r) => setTimeout(r, 400));
    expect(received.length).toBe(before);
    const reset = (await inject('POST', `/api/v1/destinations/${d.id}/reset-circuit`, k)).json();
    expect(reset.health.circuit).toBe('closed');
    await waitFor(async () => received.length > before);
  });

  it('times out slow receivers', async () => {
    const slow = http.createServer((_req, res) => setTimeout(() => res.end('late'), 2000));
    await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
    const k = await newProject();
    await inject('POST', '/api/v1/destinations', k, { name: 'slow', url: `http://127.0.0.1:${(slow.address() as AddressInfo).port}/`, timeout_ms: 500, max_attempts: 1 });
    const pub = (await inject('POST', '/api/v1/events', k, { event_type: 'x', payload: {} })).json();
    const dead = await waitFor(async () => {
      const r = (await inject('GET', `/api/v1/deliveries?event_id=${pub.event.id}`, k)).json().data[0];
      return r?.status === 'dead' && r;
    });
    expect(dead.last_error).toMatch(/timed out/);
    slow.closeAllConnections();
    slow.close();
  });
});

describe('publishing API', () => {
  it('is idempotent', async () => {
    const k = await newProject();
    await inject('POST', '/api/v1/destinations', k, { name: 'r', url: `${receiverUrl}/r` });
    const a = await inject('POST', '/api/v1/events', k, { event_type: 'x', payload: { n: 1 } }, { 'idempotency-key': 'once' });
    const b = await inject('POST', '/api/v1/events', k, { event_type: 'x', payload: { n: 1 } }, { 'idempotency-key': 'once' });
    expect(a.statusCode).toBe(202);
    expect(b.statusCode).toBe(200);
    expect(b.json().duplicate).toBe(true);
    expect(b.json().event.id).toBe(a.json().event.id);
    await waitFor(async () => received.length === 1);
    await new Promise((r) => setTimeout(r, 200));
    expect(received).toHaveLength(1);
    const env = JSON.parse(received[0]!.body);
    expect(env).toMatchObject({ type: 'x', data: { n: 1 } });
  });

  it('replays events and supports targeted publish', async () => {
    const k = await newProject();
    const d1 = (await inject('POST', '/api/v1/destinations', k, { name: 'one', url: `${receiverUrl}/one` })).json();
    await inject('POST', '/api/v1/destinations', k, { name: 'two', url: `${receiverUrl}/two` });
    const t = (await inject('POST', '/api/v1/events', k, { event_type: 'x', payload: {}, destination_ids: [d1.id] })).json();
    expect(t.deliveries).toBe(1);
    await waitFor(async () => received.length === 1);
    expect(received[0]!.path).toBe('/one');
    const r = (await inject('POST', `/api/v1/events/${t.event.id}/replay`, k, {})).json();
    expect(r.deliveries).toHaveLength(2);
    await waitFor(async () => received.length === 3);
  });

  it('reports stats', async () => {
    const k = await newProject();
    await inject('POST', '/api/v1/events', k, { event_type: 'x', payload: {} });
    const s = (await inject('GET', '/api/v1/stats', k)).json();
    expect(s.events).toBe(1);
    expect(s.hourly).toHaveLength(24);
    expect(s.hourly[23].events).toBe(1);
  });
});

describe('security', () => {
  it('blocks private destinations when SSRF protection is on', async () => {
    const strict = await buildApp(
      { db, config: { ...config, BLOCK_PRIVATE_NETWORKS: true }, auth: new Authenticator(db), bus: null },
      pino({ level: 'silent' }),
    );
    const k = (await strict.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 's' } })).json().api_key;
    for (const url of ['http://127.0.0.1/x', 'http://169.254.169.254/latest', 'http://localhost:8080', 'http://10.0.0.5/']) {
      const r = await strict.inject({ method: 'POST', url: '/api/v1/destinations', headers: { authorization: `Bearer ${k}` }, payload: { name: 'x', url } });
      expect(r.statusCode, url).toBe(400);
    }
    await strict.close();
  });

  it('re-checks destinations at delivery time', async () => {
    const strictWorker = new DeliveryWorker(db, { ...config, BLOCK_PRIVATE_NETWORKS: true }, pino({ level: 'silent' }));
    const k = await newProject();
    // Saved while protection was off; the strict worker must still refuse it.
    const d = (await inject('POST', '/api/v1/destinations', k, { name: 'sneaky', url: `${receiverUrl}/sneaky`, max_attempts: 1 })).json();
    await worker.stop(1000);
    const pub = (await inject('POST', '/api/v1/events', k, { event_type: 'x', payload: {} })).json();
    strictWorker.start();
    const dead = await waitFor(async () => {
      const r = (await inject('GET', `/api/v1/deliveries?event_id=${pub.event.id}`, k)).json().data[0];
      return r?.status === 'dead' && r;
    });
    expect(dead.last_error).toMatch(/private/);
    expect(received.find((r) => r.path === '/sneaky')).toBeUndefined();
    await strictWorker.stop(1000);
    worker = new DeliveryWorker(db, config, pino({ level: 'silent' }));
    worker.start();
    expect(d.id).toBeTruthy();
  });

  it('serves security headers and hides secrets in listings', async () => {
    const k = await newProject();
    await inject('POST', '/api/v1/destinations', k, { name: 'x', url: 'https://example.com/h' });
    const r = await inject('GET', '/api/v1/destinations', k);
    expect(r.json().data[0].secret).toContain('…');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-security-policy']).toContain("default-src 'self'");
  });
});

describe('operations', () => {
  it('exposes health, readiness, metrics and OpenAPI', async () => {
    expect((await app.inject('/healthz')).json()).toEqual({ status: 'ok' });
    expect((await app.inject('/readyz')).statusCode).toBe(200);
    expect((await app.inject('/metrics')).body).toContain('hookforge_delivery_attempts_total');
    const spec = (await app.inject('/docs/json')).json();
    expect(spec.paths['/api/v1/events']).toBeDefined();
  });

  it('enforces retention', async () => {
    const k = await newProject();
    const pub = (await inject('POST', '/api/v1/events', k, { event_type: 'old', payload: {} })).json();
    await db.query(`UPDATE events SET received_at = now() - interval '30 days' WHERE id = $1`, [pub.event.id]);
    const m = new Maintenance(db, config, pino({ level: 'silent' }));
    const res = await m.runOnce();
    expect(res?.expired).toBeGreaterThanOrEqual(1);
    expect((await inject('GET', `/api/v1/events/${pub.event.id}`, k)).statusCode).toBe(404);
  });
});
