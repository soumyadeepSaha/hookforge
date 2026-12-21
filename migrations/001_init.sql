-- HookForge initial schema

CREATE TABLE projects (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  api_key_hash    TEXT NOT NULL UNIQUE,
  api_key_prefix  TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sources (
  id                     TEXT PRIMARY KEY,
  project_id             TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name                   TEXT NOT NULL,
  slug                   TEXT NOT NULL UNIQUE,
  enabled                BOOLEAN NOT NULL DEFAULT true,
  -- { "type": "none" | "hmac_sha256" | "github" | "stripe" | "standard_webhooks" | "shared_secret", "secret": "...", "header": "..." }
  verification           JSONB NOT NULL DEFAULT '{"type":"none"}'::jsonb,
  -- JSON path (dot notation) used to derive the event type from the payload, e.g. "type" or "action"
  event_type_path        TEXT,
  response_status        INTEGER NOT NULL DEFAULT 202,
  response_body          TEXT,
  response_content_type  TEXT NOT NULL DEFAULT 'application/json',
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX sources_project_idx ON sources(project_id);

CREATE TABLE destinations (
  id                    TEXT PRIMARY KEY,
  project_id            TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  url                   TEXT NOT NULL,
  secret                TEXT NOT NULL,
  enabled               BOOLEAN NOT NULL DEFAULT true,
  source_ids            TEXT[] NOT NULL DEFAULT '{}',
  event_types           TEXT[] NOT NULL DEFAULT '{}',
  filter                JSONB,
  headers               JSONB NOT NULL DEFAULT '{}'::jsonb,
  timeout_ms            INTEGER NOT NULL DEFAULT 15000,
  max_attempts          INTEGER NOT NULL DEFAULT 8,
  rate_limit_per_sec    INTEGER,
  consecutive_failures  INTEGER NOT NULL DEFAULT 0,
  circuit_open_until    TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX destinations_project_idx ON destinations(project_id);

CREATE TABLE events (
  id               TEXT PRIMARY KEY,
  project_id       TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_id        TEXT REFERENCES sources(id) ON DELETE SET NULL,
  event_type       TEXT,
  payload          JSONB,
  raw_body         TEXT,
  content_type     TEXT,
  method           TEXT NOT NULL DEFAULT 'POST',
  path             TEXT,
  query            JSONB NOT NULL DEFAULT '{}'::jsonb,
  headers          JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip               TEXT,
  idempotency_key  TEXT,
  verified         BOOLEAN,
  size_bytes       INTEGER NOT NULL DEFAULT 0,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX events_project_received_idx ON events(project_id, received_at DESC);
CREATE INDEX events_source_received_idx ON events(source_id, received_at DESC);
CREATE INDEX events_received_idx ON events(received_at);
CREATE UNIQUE INDEX events_idempotency_idx ON events(project_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE deliveries (
  id                TEXT PRIMARY KEY,
  project_id        TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  event_id          TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  destination_id    TEXT NOT NULL REFERENCES destinations(id) ON DELETE CASCADE,
  -- pending (awaiting attempt or retry) | processing | succeeded | dead (attempts exhausted) | cancelled
  status            TEXT NOT NULL DEFAULT 'pending',
  attempts          INTEGER NOT NULL DEFAULT 0,
  max_attempts      INTEGER NOT NULL DEFAULT 8,
  next_attempt_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_until      TIMESTAMPTZ,
  last_status_code  INTEGER,
  last_error        TEXT,
  last_duration_ms  INTEGER,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at      TIMESTAMPTZ
);
CREATE INDEX deliveries_due_idx ON deliveries(next_attempt_at) WHERE status = 'pending';
CREATE INDEX deliveries_stale_idx ON deliveries(locked_until) WHERE status = 'processing';
CREATE INDEX deliveries_event_idx ON deliveries(event_id);
CREATE INDEX deliveries_destination_idx ON deliveries(destination_id, created_at DESC);
CREATE INDEX deliveries_project_idx ON deliveries(project_id, created_at DESC);

CREATE TABLE delivery_attempts (
  id                BIGSERIAL PRIMARY KEY,
  delivery_id       TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  attempt_no        INTEGER NOT NULL,
  request_url       TEXT NOT NULL,
  request_headers   JSONB NOT NULL DEFAULT '{}'::jsonb,
  response_status   INTEGER,
  response_headers  JSONB,
  response_body     TEXT,
  duration_ms       INTEGER,
  error             TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX delivery_attempts_delivery_idx ON delivery_attempts(delivery_id, attempt_no);
