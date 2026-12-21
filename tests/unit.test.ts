import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { isRetryableStatus, parseRetryAfterMs, retryDelayMs } from '../src/lib/backoff.js';
import { generateApiKey, generateSigningSecret, hashApiKey, signStandardWebhook, verifyInbound, verifyStandardWebhook } from '../src/lib/crypto.js';
import { FilterError, matchesFilter, validateFilter } from '../src/lib/filter.js';
import { newId } from '../src/lib/ids.js';
import { isPrivateAddress, safeLookup, UnsafeUrlError, validateDestinationUrl } from '../src/lib/ssrf.js';
import { deriveEventType, destinationAccepts, eventTypeMatches } from '../src/services/routing.js';

describe('ids', () => {
  it('are prefixed and sort by creation time', async () => {
    const a = newId('evt');
    await new Promise((r) => setTimeout(r, 2));
    const b = newId('evt');
    expect(a).toMatch(/^evt_[0-9a-z]{26}$/);
    expect(a < b).toBe(true);
  });
});

describe('api keys', () => {
  it('hash deterministically and expose only a prefix', () => {
    const k = generateApiKey();
    expect(k.key.startsWith('hf_live_')).toBe(true);
    expect(k.hash).toBe(hashApiKey(k.key));
    expect(k.prefix).toBe(k.key.slice(0, 12));
  });
});

describe('standard webhooks signing', () => {
  it('matches the reference vector from the spec', () => {
    // Test vector from https://github.com/standard-webhooks/standard-webhooks
    const sig = signStandardWebhook(
      'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
      'msg_p5jXN8AQM9LWM0D4loKWxJek',
      1614265330,
      '{"test": 2432232314}',
    );
    expect(sig).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });

  it('round-trips and rejects tampering or stale timestamps', () => {
    const secret = generateSigningSecret();
    const now = Math.floor(Date.now() / 1000);
    const body = '{"hello":"world"}';
    const headers = { 'webhook-id': 'evt_1', 'webhook-timestamp': String(now), 'webhook-signature': signStandardWebhook(secret, 'evt_1', now, body) };
    expect(verifyStandardWebhook(secret, headers, body)).toBe(true);
    expect(verifyStandardWebhook(secret, headers, body + ' ')).toBe(false);
    expect(verifyStandardWebhook(secret, headers, body, 300, now + 1000)).toBe(false);
    expect(verifyStandardWebhook(secret, { ...headers, 'webhook-signature': `v1,bogus ${headers['webhook-signature']}` }, body)).toBe(true);
  });
});

describe('inbound verification', () => {
  const body = '{"action":"opened"}';
  it('returns null when nothing is configured', () => {
    expect(verifyInbound({ type: 'none' }, {}, body)).toBeNull();
  });
  it('verifies GitHub signatures', () => {
    const sig = `sha256=${createHmac('sha256', 's3cret').update(body).digest('hex')}`;
    expect(verifyInbound({ type: 'github', secret: 's3cret' }, { 'x-hub-signature-256': sig }, body)).toBe(true);
    expect(verifyInbound({ type: 'github', secret: 'other' }, { 'x-hub-signature-256': sig }, body)).toBe(false);
    expect(verifyInbound({ type: 'github', secret: 's3cret' }, {}, body)).toBe(false);
  });
  it('verifies Stripe signatures with timestamp tolerance', () => {
    const t = 1_700_000_000;
    const v1 = createHmac('sha256', 'whsec_test').update(`${t}.${body}`).digest('hex');
    const header = { 'stripe-signature': `t=${t},v1=${v1},v0=ignored` };
    expect(verifyInbound({ type: 'stripe', secret: 'whsec_test' }, header, body, t + 10)).toBe(true);
    expect(verifyInbound({ type: 'stripe', secret: 'whsec_test' }, header, body, t + 1000)).toBe(false);
  });
  it('verifies generic HMAC in hex or base64, with or without a prefix', () => {
    const hex = createHmac('sha256', 'k').update(body).digest('hex');
    const b64 = createHmac('sha256', 'k').update(body).digest('base64');
    const cfg = { type: 'hmac_sha256' as const, secret: 'k', header: 'X-Sig' };
    expect(verifyInbound(cfg, { 'x-sig': hex }, body)).toBe(true);
    expect(verifyInbound(cfg, { 'x-sig': `sha256=${hex}` }, body)).toBe(true);
    expect(verifyInbound(cfg, { 'x-sig': b64 }, body)).toBe(true);
    expect(verifyInbound(cfg, { 'x-sig': 'nope' }, body)).toBe(false);
  });
  it('verifies shared secrets', () => {
    expect(verifyInbound({ type: 'shared_secret', secret: 'abc' }, { 'x-webhook-secret': 'abc' }, body)).toBe(true);
    expect(verifyInbound({ type: 'shared_secret', secret: 'abc' }, { 'x-webhook-secret': 'abd' }, body)).toBe(false);
  });
});

describe('filters', () => {
  const doc = { payload: { type: 'invoice.paid', amount: 1500, tags: ['vip', 'eu'], customer: { country: 'DE' } }, headers: { 'x-env': 'prod' } };
  it.each([
    [{ 'payload.type': 'invoice.paid' }, true],
    [{ 'payload.type': 'invoice.failed' }, false],
    [{ 'payload.amount': { $gte: 1000, $lt: 2000 } }, true],
    [{ 'payload.amount': { $gt: 1500 } }, false],
    [{ 'payload.customer.country': { $in: ['DE', 'FR'] } }, true],
    [{ 'payload.customer.country': { $nin: ['DE'] } }, false],
    [{ 'payload.tags': 'vip' }, true],
    [{ 'payload.tags': { $contains: 'eu' } }, true],
    [{ 'payload.missing': { $exists: false } }, true],
    [{ 'payload.type': { $regex: '^invoice\\.' } }, true],
    [{ 'payload.type': { $startsWith: 'invoice.' } }, true],
    [{ $or: [{ 'payload.amount': { $lt: 10 } }, { 'headers.x-env': 'prod' }] }, true],
    [{ $and: [{ 'payload.amount': { $lt: 10 } }, { 'headers.x-env': 'prod' }] }, false],
    [{ $not: { 'payload.type': 'invoice.paid' } }, false],
    [{ 'payload.type': { $not: { $eq: 'x' } } }, true],
  ])('%j -> %s', (filter, expected) => {
    validateFilter(filter);
    expect(matchesFilter(doc, filter)).toBe(expected);
  });
  it('rejects unknown operators, bad regexes and deep nesting', () => {
    expect(() => validateFilter({ a: { $where: 'x' } })).toThrow(FilterError);
    expect(() => validateFilter({ a: { $regex: '(a+)+$' } })).toThrow(FilterError);
    expect(() => validateFilter({ a: { $regex: '[' } })).toThrow(FilterError);
    let deep: Record<string, unknown> = { a: 1 };
    for (let i = 0; i < 12; i++) deep = { $not: deep };
    expect(() => validateFilter(deep)).toThrow(FilterError);
  });
});

describe('ssrf protection', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.5.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1'])(
    'blocks %s',
    (ip) => expect(isPrivateAddress(ip)).toBe(true),
  );
  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'])('allows %s', (ip) => expect(isPrivateAddress(ip)).toBe(false));
  it('validates URLs', () => {
    expect(() => validateDestinationUrl('http://localhost:3000/x', true)).toThrow(UnsafeUrlError);
    expect(() => validateDestinationUrl('http://169.254.169.254/latest/meta-data', true)).toThrow(UnsafeUrlError);
    expect(() => validateDestinationUrl('http://[::1]/', true)).toThrow(UnsafeUrlError);
    expect(() => validateDestinationUrl('ftp://example.com', true)).toThrow(UnsafeUrlError);
    expect(() => validateDestinationUrl('https://user:pw@example.com', true)).toThrow(UnsafeUrlError);
    expect(validateDestinationUrl('https://example.com/hook', true).hostname).toBe('example.com');
    expect(validateDestinationUrl('http://localhost:3000/x', false).port).toBe('3000');
  });
  it('refuses DNS answers that point at private addresses', async () => {
    const err = await new Promise<Error | null>((resolve) => safeLookup('localhost', {}, (e) => resolve(e)));
    expect(err).toBeInstanceOf(UnsafeUrlError);
  });
});

describe('backoff', () => {
  it('grows and stays within jitter bounds', () => {
    expect(retryDelayMs(1, () => 0.5)).toBe(5000);
    expect(retryDelayMs(2, () => 0.5)).toBe(30_000);
    expect(retryDelayMs(1, () => 0)).toBe(4000);
    expect(retryDelayMs(1, () => 1)).toBe(6000);
    expect(retryDelayMs(99, () => 0.5)).toBe(24 * 3600 * 1000);
  });
  it('parses Retry-After', () => {
    expect(parseRetryAfterMs('10')).toBe(10_000);
    expect(parseRetryAfterMs(new Date(Date.now() + 60_000).toUTCString())).toBeGreaterThan(50_000);
    expect(parseRetryAfterMs('garbage')).toBeNull();
    expect(parseRetryAfterMs('999999999')).toBe(24 * 3600 * 1000);
  });
  it('classifies statuses', () => {
    expect([500, 502, 503, 429, 408].every(isRetryableStatus)).toBe(true);
    expect([400, 401, 404, 410, 422].some(isRetryableStatus)).toBe(false);
  });
});

describe('routing', () => {
  it('matches event type patterns', () => {
    expect(eventTypeMatches([], 'a')).toBe(true);
    expect(eventTypeMatches(['*'], null)).toBe(true);
    expect(eventTypeMatches(['invoice.*'], 'invoice.paid')).toBe(true);
    expect(eventTypeMatches(['invoice.*'], 'invoices')).toBe(false);
    expect(eventTypeMatches(['push'], 'pull_request')).toBe(false);
  });
  it('applies source, type and filter rules together', () => {
    const ev = { source_id: 'src_1', event_type: 'push', payload: { ref: 'main' }, headers: {}, query: {}, method: 'POST' };
    const base = { enabled: true, source_ids: [] as string[], event_types: [] as string[], filter: null };
    expect(destinationAccepts(base, ev)).toBe(true);
    expect(destinationAccepts({ ...base, enabled: false }, ev)).toBe(false);
    expect(destinationAccepts({ ...base, source_ids: ['src_2'] }, ev)).toBe(false);
    expect(destinationAccepts({ ...base, filter: { 'payload.ref': 'main' } }, ev)).toBe(true);
    expect(destinationAccepts({ ...base, filter: { 'payload.ref': 'dev' } }, ev)).toBe(false);
  });
  it('derives event types from headers and payloads', () => {
    expect(deriveEventType({ action: 'opened' }, { 'x-github-event': 'pull_request' }, null)).toBe('pull_request.opened');
    expect(deriveEventType({ type: 'charge.succeeded' }, {}, null)).toBe('charge.succeeded');
    expect(deriveEventType({ data: { kind: 'x' } }, {}, 'data.kind')).toBe('x');
    expect(deriveEventType(null, {}, null)).toBeNull();
  });
});
