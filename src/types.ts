import type { VerificationConfig } from './lib/crypto.js';
import type { Filter } from './lib/filter.js';

export interface ProjectRow {
  id: string;
  name: string;
  api_key_hash: string;
  api_key_prefix: string;
  created_at: Date;
}

export interface SourceRow {
  id: string;
  project_id: string;
  name: string;
  slug: string;
  enabled: boolean;
  verification: VerificationConfig;
  event_type_path: string | null;
  response_status: number;
  response_body: string | null;
  response_content_type: string;
  created_at: Date;
  updated_at: Date;
}

export interface DestinationRow {
  id: string;
  project_id: string;
  name: string;
  url: string;
  secret: string;
  enabled: boolean;
  source_ids: string[];
  event_types: string[];
  filter: Filter | null;
  headers: Record<string, string>;
  timeout_ms: number;
  max_attempts: number;
  rate_limit_per_sec: number | null;
  consecutive_failures: number;
  circuit_open_until: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface EventRow {
  id: string;
  project_id: string;
  source_id: string | null;
  event_type: string | null;
  payload: unknown;
  raw_body: string | null;
  content_type: string | null;
  method: string;
  path: string | null;
  query: Record<string, unknown>;
  headers: Record<string, string>;
  ip: string | null;
  idempotency_key: string | null;
  verified: boolean | null;
  size_bytes: number;
  received_at: Date;
}

export type DeliveryStatus = 'pending' | 'processing' | 'succeeded' | 'dead' | 'cancelled';

export interface DeliveryRow {
  id: string;
  project_id: string;
  event_id: string;
  destination_id: string;
  status: DeliveryStatus;
  attempts: number;
  max_attempts: number;
  next_attempt_at: Date;
  locked_until: Date | null;
  last_status_code: number | null;
  last_error: string | null;
  last_duration_ms: number | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

export interface AttemptRow {
  id: number;
  delivery_id: string;
  attempt_no: number;
  request_url: string;
  request_headers: Record<string, string>;
  response_status: number | null;
  response_headers: Record<string, string> | null;
  response_body: string | null;
  duration_ms: number | null;
  error: string | null;
  created_at: Date;
}
