import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0', 'yes', 'no'])
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  HOST: z.string().default('0.0.0.0'),
  /** web = HTTP API only, worker = delivery workers only, all = both in one process */
  ROLE: z.enum(['web', 'worker', 'all']).default('all'),
  DATABASE_URL: z.string().min(1).default('postgres://postgres:postgres@localhost:54329/hookforge'),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(200).default(20),
  DATABASE_SSL: bool.default(false),
  /** Public base URL used to render ingest URLs, e.g. https://hooks.example.com */
  PUBLIC_URL: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: bool.default(true),
  /** When set, /metrics requires `Authorization: Bearer <token>`. */
  METRICS_TOKEN: z.string().min(16).optional(),

  // Ingestion
  MAX_BODY_BYTES: z.coerce.number().int().min(1024).default(1024 * 1024),
  INGEST_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(600),
  API_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).default(300),
  SIGNUP_RATE_LIMIT_PER_HOUR: z.coerce.number().int().min(1).default(20),
  ALLOW_PUBLIC_SIGNUP: bool.default(true),

  // Delivery
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(500).default(16),
  WORKER_POLL_MS: z.coerce.number().int().min(50).default(500),
  DELIVERY_TIMEOUT_MS: z.coerce.number().int().min(500).max(120_000).default(15_000),
  DELIVERY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(8),
  /** Block deliveries to private / loopback / link-local networks (SSRF protection). */
  BLOCK_PRIVATE_NETWORKS: bool.default(true),
  CIRCUIT_FAILURE_THRESHOLD: z.coerce.number().int().min(1).default(10),
  CIRCUIT_COOLDOWN_MS: z.coerce.number().int().min(1000).default(60_000),

  // Retention
  RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(7),
  MAX_EVENTS_PER_PROJECT: z.coerce.number().int().min(100).default(100_000),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Treat empty values (e.g. `METRICS_TOKEN=` in an .env file) as unset.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
