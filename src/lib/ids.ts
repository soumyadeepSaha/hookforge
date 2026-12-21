import { randomBytes } from 'node:crypto';

// Crockford base32: lexicographically sortable, URL safe, no ambiguous characters.
const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

function encodeTime(ms: number, len = 10): string {
  let out = '';
  let n = ms;
  for (let i = 0; i < len; i++) {
    out = ALPHABET[n % 32] + out;
    n = Math.floor(n / 32);
  }
  return out;
}

export function randomString(len: number): string {
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i]! % 32];
  return out;
}

/** Time-sortable id (ULID-like) with a type prefix, e.g. `evt_01hx...`. */
export function newId(prefix: 'prj' | 'src' | 'dst' | 'evt' | 'dlv' | 'msg'): string {
  return `${prefix}_${encodeTime(Date.now())}${randomString(16)}`;
}

/** Unguessable public slug for ingest URLs. */
export function newSlug(): string {
  return randomString(24);
}
