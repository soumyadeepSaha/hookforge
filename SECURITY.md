# Security

## Reporting a vulnerability

Please open a private security advisory on GitHub (Security → Advisories → Report a vulnerability) rather than a public issue.

## Design notes

- **API keys** are random 192-bit tokens, shown once and stored only as SHA-256 hashes.
- **Tenant isolation**: every query is scoped by project id; cross-project access returns 404.
- **Inbound signatures** (GitHub, Stripe, Standard Webhooks, HMAC, shared secret) are checked over the raw body with constant-time comparison. Stripe and Standard Webhooks also check timestamps (5 minute tolerance) to stop replays. Requests that fail verification are recorded for debugging but never delivered.
- **Outbound signing** follows Standard Webhooks with a per-destination `whsec_` secret that can be rotated.
- **SSRF**: destination URLs must be http(s), carry no credentials and may not target private, loopback, link-local, CGNAT, multicast or cloud-metadata addresses. This is checked when a URL is saved, before every attempt, and again at connect time on the resolved IP (defeats DNS rebinding). Redirects are never followed. Response bodies are capped at 8 KB.
- **Filters** are a fixed operator set, not code. Regexes are length-limited, patterns with nested quantifiers are rejected, and inputs are truncated before matching.
- **Dashboard** renders all webhook data through `textContent` (no `innerHTML`) under a strict Content Security Policy with no inline scripts.
- **Live stream** authentication uses 60-second HMAC-signed tickets, so API keys never appear in URLs or access logs. Authorization headers are redacted from logs and from stored inbound headers.
- **Abuse limits**: per-IP and per-key rate limits, request body size limits, a cap on sources/destinations per project, data retention and per-project event caps.
