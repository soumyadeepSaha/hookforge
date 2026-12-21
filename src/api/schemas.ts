import { z } from 'zod';
import { FilterError, validateFilter } from '../lib/filter.js';

const name = z.string().trim().min(1).max(100);

export const createProjectBody = z.object({ name: name.default('My project') });

const verification = z
  .object({
    type: z.enum(['none', 'hmac_sha256', 'github', 'stripe', 'standard_webhooks', 'shared_secret']),
    secret: z.string().min(1).max(500).optional(),
    header: z
      .string()
      .regex(/^[A-Za-z0-9-]+$/)
      .max(100)
      .optional(),
  })
  .refine((v) => v.type === 'none' || !!v.secret, { message: 'secret is required for this verification type', path: ['secret'] });

export const createSourceBody = z.object({
  name,
  enabled: z.boolean().default(true),
  verification: verification.default({ type: 'none' }),
  event_type_path: z.string().max(200).nullable().optional(),
  response: z
    .object({
      status: z.number().int().min(200).max(299).default(202),
      body: z.string().max(10_000).nullable().optional(),
      content_type: z.string().max(100).default('application/json'),
    })
    .optional(),
});
export const updateSourceBody = createSourceBody.partial();

const filter = z
  .record(z.string(), z.unknown())
  .nullable()
  .superRefine((f, ctx) => {
    if (!f) return;
    try {
      validateFilter(f);
    } catch (e) {
      ctx.addIssue({ code: 'custom', message: e instanceof FilterError ? e.message : 'invalid filter' });
    }
  });

const headerMap = z
  .record(z.string().regex(/^[A-Za-z0-9-]+$/, 'invalid header name').max(100), z.string().max(2000))
  .refine((h) => Object.keys(h).length <= 30, 'at most 30 custom headers')
  .refine(
    (h) => !Object.keys(h).some((k) => ['host', 'content-length', 'transfer-encoding', 'connection'].includes(k.toLowerCase()) || k.toLowerCase().startsWith('webhook-')),
    'header is reserved',
  );

export const createDestinationBody = z.object({
  name,
  url: z.string().url().max(2000),
  enabled: z.boolean().default(true),
  secret: z
    .string()
    .regex(/^whsec_[A-Za-z0-9+/=]{24,}$/, 'secret must look like whsec_<base64>')
    .optional(),
  source_ids: z.array(z.string().max(64)).max(100).default([]),
  event_types: z.array(z.string().min(1).max(200)).max(100).default([]),
  filter: filter.optional(),
  headers: headerMap.default({}),
  timeout_ms: z.number().int().min(500).max(60_000).default(15_000),
  max_attempts: z.number().int().min(1).max(20).default(8),
  rate_limit_per_sec: z.number().int().min(1).max(10_000).nullable().optional(),
});
export const updateDestinationBody = createDestinationBody.omit({ secret: true }).partial();

export const publishEventBody = z.object({
  event_type: z.string().min(1).max(200),
  payload: z.unknown(),
  idempotency_key: z.string().min(1).max(200).optional(),
  /** Restrict delivery to these destinations (still subject to their filters). */
  destination_ids: z.array(z.string()).max(100).optional(),
});

export const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Opaque cursor: pass `next_cursor` from the previous page. */
  cursor: z.string().max(200).optional(),
});

export const eventsQuery = listQuery.extend({
  source_id: z.string().optional(),
  event_type: z.string().optional(),
});

export const deliveriesQuery = listQuery.extend({
  status: z.enum(['pending', 'processing', 'succeeded', 'dead', 'cancelled']).optional(),
  destination_id: z.string().optional(),
  event_id: z.string().optional(),
});

export const replayBody = z.object({ destination_id: z.string().optional() }).default({});
