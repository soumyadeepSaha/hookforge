import type { AttemptRow, DeliveryRow, DestinationRow, EventRow, ProjectRow, SourceRow } from '../types.js';

export function ingestUrl(baseUrl: string, slug: string): string {
  return `${baseUrl.replace(/\/$/, '')}/in/${slug}`;
}

export const presentProject = (p: ProjectRow) => ({
  id: p.id,
  name: p.name,
  api_key_prefix: p.api_key_prefix,
  created_at: p.created_at,
});

export const presentSource = (s: SourceRow, baseUrl: string) => ({
  id: s.id,
  name: s.name,
  slug: s.slug,
  ingest_url: ingestUrl(baseUrl, s.slug),
  enabled: s.enabled,
  verification: { type: s.verification?.type ?? 'none', header: s.verification?.header ?? null, has_secret: !!s.verification?.secret },
  event_type_path: s.event_type_path,
  response: { status: s.response_status, body: s.response_body, content_type: s.response_content_type },
  created_at: s.created_at,
  updated_at: s.updated_at,
});

export const maskSecret = (secret: string) => `${secret.slice(0, 10)}…${secret.slice(-4)}`;

export const presentDestination = (d: DestinationRow, revealSecret = false) => ({
  id: d.id,
  name: d.name,
  url: d.url,
  enabled: d.enabled,
  secret: revealSecret ? d.secret : maskSecret(d.secret),
  source_ids: d.source_ids,
  event_types: d.event_types,
  filter: d.filter,
  headers: d.headers,
  timeout_ms: d.timeout_ms,
  max_attempts: d.max_attempts,
  rate_limit_per_sec: d.rate_limit_per_sec,
  health: {
    consecutive_failures: d.consecutive_failures,
    circuit: d.circuit_open_until && d.circuit_open_until.getTime() > Date.now() ? 'open' : 'closed',
    circuit_open_until: d.circuit_open_until,
  },
  created_at: d.created_at,
  updated_at: d.updated_at,
});

export const presentEvent = (e: EventRow, full = false) => ({
  id: e.id,
  source_id: e.source_id,
  event_type: e.event_type,
  method: e.method,
  path: e.path,
  content_type: e.content_type,
  size_bytes: e.size_bytes,
  verified: e.verified,
  idempotency_key: e.idempotency_key,
  ip: e.ip,
  received_at: e.received_at,
  ...(full ? { payload: e.payload, raw_body: e.payload === null ? e.raw_body : undefined, headers: e.headers, query: e.query } : {}),
});

export const presentDelivery = (d: DeliveryRow) => ({
  id: d.id,
  event_id: d.event_id,
  destination_id: d.destination_id,
  status: d.status,
  attempts: d.attempts,
  max_attempts: d.max_attempts,
  next_attempt_at: d.status === 'pending' ? d.next_attempt_at : null,
  last_status_code: d.last_status_code,
  last_error: d.last_error,
  last_duration_ms: d.last_duration_ms,
  created_at: d.created_at,
  updated_at: d.updated_at,
  completed_at: d.completed_at,
});

export const presentAttempt = (a: AttemptRow) => ({
  attempt: a.attempt_no,
  request_url: a.request_url,
  request_headers: a.request_headers,
  response_status: a.response_status,
  response_headers: a.response_headers,
  response_body: a.response_body,
  duration_ms: a.duration_ms,
  error: a.error,
  created_at: a.created_at,
});
