<p align="center">
  <img src="public/favicon.svg" width="72" alt="HookForge logo" />
</p>

<h1 align="center">HookForge</h1>
<p align="center"><b>Webhooks that never drop.</b><br/>An open source, self-hostable webhook gateway: capture, verify, filter, fan out, sign, retry and replay.</p>

<p align="center">
  <a href="../../actions/workflows/ci.yml"><img alt="CI" src="../../actions/workflows/ci.yml/badge.svg" /></a>
  <img alt="Node 22" src="https://img.shields.io/badge/node-22-3c873a" />
  <img alt="Postgres" src="https://img.shields.io/badge/postgres-17-336791" />
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-blue" />
</p>

---

HookForge sits between the services that **send** webhooks (GitHub, Stripe, Shopify, your own apps) and the endpoints that **receive** them. Every request is stored first, then delivered to every matching destination with signatures, retries, backoff and circuit breakers. Nothing is lost when a receiver is down, and you can watch it all live.

```
 GitHub   ─┐                                   ┌─▶ billing-service   ✅ 200 in 42ms
 Stripe   ─┼─▶  /in/<source>  ─▶  HookForge  ─┼─▶ analytics         ↻ retry in 30s (503)
 Your app ─┘    POST /api/v1/events            └─▶ slack-bridge      ✅ 200 in 120ms
```

## Features

**Ingest**
- Unique, unguessable ingest URL per **source**, accepting any method and any sub-path (`/in/<slug>/anything`)
- Built-in signature verification: **GitHub**, **Stripe**, **Standard Webhooks**, generic **HMAC-SHA256** (hex/base64), **shared secret**
- Raw body preserved byte-for-byte; JSON and form bodies are parsed for filtering
- Automatic handshakes for Slack `url_verification` and Meta `hub.challenge`
- Automatic event type detection (`x-github-event` + `action`, `type`, `event`, …) or an explicit JSON path
- Idempotency (`Idempotency-Key`, `X-GitHub-Delivery`): duplicates are accepted but delivered once
- Publishing API for your own apps: `POST /api/v1/events`

**Route**
- Fan out to any number of **destinations**
- Route by source, by event type (`invoice.*` wildcards) and by **JSON filters** (`$eq $ne $in $nin $gt $gte $lt $lte $exists $contains $regex $startsWith $endsWith $and $or $not`)
- Custom headers per destination

**Deliver**
- Signed with the [Standard Webhooks](https://www.standardwebhooks.com) scheme (`webhook-id`, `webhook-timestamp`, `webhook-signature`), checked against the spec's test vector
- Exponential backoff with jitter: 5s → 30s → 2m → 10m → 30m → 1h → 3h → 6h …
- Honors `Retry-After` on 429/503; permanent 4xx errors are not retried
- **Circuit breaker** per destination, plus per-destination **rate limits** and timeouts
- Full attempt log: request headers, response status, headers, body and latency
- One-click **retry**, **replay** (to all or one destination), **recover all dead**, and **cancel**

**Operate**
- Real-time dashboard with a live request inspector and an animated flow graph (Server-Sent Events over Postgres `LISTEN/NOTIFY`, so it works across instances)
- Separate `web` and `worker` roles that scale independently; the queue uses `FOR UPDATE SKIP LOCKED`, so any number of workers can run safely
- Leases with crash recovery: if a worker dies mid-delivery, another one picks the delivery up
- **SSRF protection**: private, loopback, link-local and metadata addresses are blocked when a destination is saved *and* on every connection (so DNS rebinding doesn't get through)
- Prometheus `/metrics`, `/healthz`, `/readyz`, structured JSON logs with request IDs
- OpenAPI 3.1 spec + Swagger UI at `/docs`
- Rate limiting, strict security headers (CSP, HSTS), hashed API keys, graceful shutdown
- Data retention and per-project caps
- Built-in mock receivers for testing: `/mock/ok`, `/mock/fail`, `/mock/flaky`, `/mock/slow`, `/mock/ratelimit`, `/mock/echo`

## Quick start

### Docker Compose (recommended)

```bash
git clone https://github.com/soumyadeepSaha/hookforge && cd hookforge
docker compose up -d --build
open http://localhost:8080
```

That starts Postgres, one API node and one delivery worker. Scale delivery with `docker compose up -d --scale worker=4`.

### Local development

```bash
docker run -d --name hookforge-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=hookforge -p 54329:5432 postgres:17-alpine
npm install
BLOCK_PRIVATE_NETWORKS=false npm run dev     # http://localhost:8080
npm test                                      # unit + integration tests (needs the Postgres above)
```

### One-click cloud deploy

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/soumyadeepSaha/hookforge)

A `fly.toml` is included for Fly.io, and every push to `main` publishes a multi-arch image to `ghcr.io/soumyadeepsaha/hookforge`.

## Using it

1. Open the dashboard and click **Create a free project**. You get an API key straight away.
2. Click **Set up a demo for me**, or create a **source** and paste its URL into GitHub/Stripe/etc.
3. Add **destinations**: your services, or the built-in mock receivers.
4. Open the **Live inspector** and watch requests arrive and get delivered.

### API

```bash
export HF=http://localhost:8080 KEY=hf_live_...

# Create a source with GitHub signature verification
curl -s $HF/api/v1/sources -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"name":"GitHub","verification":{"type":"github","secret":"my-gh-secret"}}'

# Deliver only big EU invoices to the billing service
curl -s $HF/api/v1/destinations -H "authorization: Bearer $KEY" -H 'content-type: application/json' -d '{
  "name": "billing",
  "url": "https://billing.example.com/webhooks",
  "event_types": ["invoice.*"],
  "filter": { "payload.amount": { "$gte": 10000 }, "payload.region": { "$in": ["eu", "uk"] } },
  "max_attempts": 10
}'

# Publish your own event (idempotent)
curl -s $HF/api/v1/events -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -H 'idempotency-key: order-1234' -d '{"event_type":"order.created","payload":{"id":1234}}'
```

The full reference is at `/docs` on your instance.

### Verifying HookForge's signatures in your receiver

Deliveries follow the Standard Webhooks spec, so you can use any of its [official libraries](https://github.com/standard-webhooks/standard-webhooks/tree/main/libraries):

```js
import { Webhook } from 'standardwebhooks';
const wh = new Webhook(process.env.HOOKFORGE_SECRET); // whsec_...
const payload = wh.verify(rawBody, req.headers);       // throws if invalid or older than 5 minutes
```

The `webhook-id` header stays the same across retries of the same event, so use it to drop duplicates.

## Architecture

```mermaid
flowchart LR
  P[Providers / your apps] -->|HTTPS| W[web nodes<br/>Fastify]
  W -->|INSERT event + deliveries<br/>in one transaction| DB[(Postgres<br/>store + queue)]
  DB -->|FOR UPDATE SKIP LOCKED| K[worker nodes]
  K -->|signed POST, retries,<br/>circuit breaker| D[Destinations]
  K -->|NOTIFY| DB
  DB -->|LISTEN| W
  W -->|SSE| UI[Dashboard]
```

- **One transaction per ingest**: the event and its fan-out deliveries are committed together, so an accepted webhook always has its deliveries queued.
- **Postgres as the queue**: no Redis or broker to run. Due deliveries are leased with `SKIP LOCKED`. A crashed worker's lease expires and the delivery is picked up again (at-least-once).
- **Realtime** uses `LISTEN/NOTIFY`, so a request handled by one node shows up live on a dashboard connected to another.

| Path | What |
|---|---|
| `src/api/public.ts` | Ingest endpoint, SSE stream, mock receivers, health/metrics |
| `src/api/routes.ts` | Management REST API |
| `src/services/` | Ingest + fan-out, routing rules |
| `src/worker/` | Delivery worker, HTTP client, maintenance |
| `src/lib/` | Signing/verification, SSRF guard, filter engine, backoff |
| `migrations/` | SQL migrations (applied automatically at startup) |
| `public/` | Dashboard (vanilla JS, no build step) |

## Configuration

All settings are environment variables and are checked at startup. See [`.env.example`](.env.example) and [`src/config.ts`](src/config.ts).

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | local | Postgres connection string |
| `ROLE` | `all` | `web`, `worker` or `all` |
| `PUBLIC_URL` | from request | Base URL shown for ingest URLs |
| `WORKER_CONCURRENCY` | `16` | Parallel deliveries per worker |
| `DELIVERY_TIMEOUT_MS` | `15000` | Upper bound for destination timeouts |
| `BLOCK_PRIVATE_NETWORKS` | `true` | SSRF protection; only disable for local development |
| `CIRCUIT_FAILURE_THRESHOLD` / `CIRCUIT_COOLDOWN_MS` | `10` / `60000` | Circuit breaker |
| `RETENTION_DAYS` / `MAX_EVENTS_PER_PROJECT` | `7` / `100000` | Data retention |
| `ALLOW_PUBLIC_SIGNUP` | `true` | Allow anyone to create a project |
| `METRICS_TOKEN` | unset | Require a bearer token for `/metrics` |

## Security

See [SECURITY.md](SECURITY.md). In short: API keys are stored as SHA-256 hashes, signatures are compared in constant time, webhook data is only ever rendered as text in the dashboard, outbound requests are SSRF-guarded and never follow redirects, and the live stream uses short-lived signed tickets so API keys never appear in URLs.

## License

MIT
