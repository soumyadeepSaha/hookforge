import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// ---------------------------------------------------------------- API keys

export function generateApiKey(): { key: string; hash: string; prefix: string } {
  const key = `hf_live_${randomBytes(24).toString('base64url')}`;
  return { key, hash: hashApiKey(key), prefix: key.slice(0, 12) };
}

export function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

// ---------------------------------------------------------------- Signing secrets

/** Standard Webhooks compatible secret: `whsec_` + base64(24 random bytes). */
export function generateSigningSecret(): string {
  return `whsec_${randomBytes(24).toString('base64')}`;
}

function secretBytes(secret: string): Buffer {
  return secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret, 'utf8');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Signs an outgoing payload per the Standard Webhooks spec (https://www.standardwebhooks.com):
 * signature = base64(HMAC-SHA256(secret, `${id}.${timestamp}.${body}`)), header value `v1,<sig>`.
 */
export function signStandardWebhook(secret: string, msgId: string, timestampSec: number, body: string): string {
  const sig = createHmac('sha256', secretBytes(secret)).update(`${msgId}.${timestampSec}.${body}`).digest('base64');
  return `v1,${sig}`;
}

export function verifyStandardWebhook(
  secret: string,
  headers: Record<string, string | undefined>,
  body: string,
  toleranceSec = 300,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  const id = headers['webhook-id'];
  const ts = headers['webhook-timestamp'];
  const sigHeader = headers['webhook-signature'];
  if (!id || !ts || !sigHeader) return false;
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > toleranceSec) return false;
  const expected = signStandardWebhook(secret, id, tsNum, body);
  return sigHeader.split(' ').some((s) => safeEqual(s, expected));
}

// ---------------------------------------------------------------- Inbound verification

export type VerificationType = 'none' | 'hmac_sha256' | 'github' | 'stripe' | 'standard_webhooks' | 'shared_secret';

export interface VerificationConfig {
  type: VerificationType;
  secret?: string;
  /** Header carrying the signature/secret (hmac_sha256 and shared_secret only). */
  header?: string;
}

/**
 * Verifies an inbound webhook against a source's verification config.
 * Returns null when no verification is configured, otherwise true/false.
 */
export function verifyInbound(
  cfg: VerificationConfig,
  headers: Record<string, string | undefined>,
  rawBody: string,
  nowSec = Math.floor(Date.now() / 1000),
): boolean | null {
  if (!cfg || cfg.type === 'none' || !cfg.secret) return null;
  const secret = cfg.secret;
  switch (cfg.type) {
    case 'shared_secret': {
      const got = headers[(cfg.header ?? 'x-webhook-secret').toLowerCase()];
      return !!got && safeEqual(got, secret);
    }
    case 'hmac_sha256': {
      const got = headers[(cfg.header ?? 'x-signature').toLowerCase()];
      if (!got) return false;
      const hex = createHmac('sha256', secret).update(rawBody).digest('hex');
      const b64 = createHmac('sha256', secret).update(rawBody).digest('base64');
      const value = got.replace(/^sha256=/i, '').trim();
      return safeEqual(value, hex) || safeEqual(value, b64);
    }
    case 'github': {
      const got = headers['x-hub-signature-256'];
      if (!got) return false;
      const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
      return safeEqual(got, expected);
    }
    case 'stripe': {
      const header = headers['stripe-signature'];
      if (!header) return false;
      let t: string | undefined;
      const sigs: string[] = [];
      for (const part of header.split(',')) {
        const idx = part.indexOf('=');
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        if (k === 't') t = v;
        else if (k === 'v1') sigs.push(v);
      }
      if (!t || sigs.length === 0) return false;
      if (Math.abs(nowSec - Number(t)) > 300) return false;
      const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
      return sigs.some((s) => safeEqual(s, expected));
    }
    case 'standard_webhooks':
      return verifyStandardWebhook(secret, headers, rawBody, 300, nowSec);
    default:
      return false;
  }
}
