import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { ZodError } from 'zod';
import type { AppContext } from './api/context.js';
import { HttpError } from './api/errors.js';
import { publicRoutes } from './api/public.js';
import { managementRoutes } from './api/routes.js';
import { httpRequests } from './metrics.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(here, '..', 'public');
const UNMETERED = /^\/(healthz|readyz|metrics)(\?|$)/;

export async function buildApp(ctx: AppContext, logger: Logger): Promise<FastifyInstance> {
  const { config } = ctx;
  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    trustProxy: config.TRUST_PROXY,
    bodyLimit: config.MAX_BODY_BYTES,
    requestIdHeader: 'x-request-id',
    genReqId: () => randomUUID(),
    return503OnClosing: true,
    routerOptions: { ignoreTrailingSlash: true, maxParamLength: 200 },
  });

  // Validation is done with zod inside handlers; JSON schemas exist only to document the API.
  app.setValidatorCompiler(() => (data) => ({ value: data }));

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        // Upgrading would break plain-http local/dev deployments; HSTS covers production.
        upgradeInsecureRequests: null,
      },
    },
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  });
  await app.register(cors, { origin: '*', methods: ['GET', 'POST', 'PATCH', 'DELETE', 'PUT', 'OPTIONS'], maxAge: 86400 });
  await app.register(rateLimit, {
    global: true,
    max: config.API_RATE_LIMIT_PER_MIN,
    timeWindow: '1 minute',
    allowList: (req) => UNMETERED.test(req.url),
    // Authenticated traffic is limited per API key, anonymous traffic per IP.
    keyGenerator: (req) => {
      const auth = req.headers.authorization;
      return auth ? `k:${createHash('sha256').update(auth).digest('hex').slice(0, 32)}` : `ip:${req.ip}`;
    },
    errorResponseBuilder: (_req, c) => ({ statusCode: 429, error: 'rate_limited', message: `Too many requests, retry in ${Math.ceil(c.ttl / 1000)}s` }),
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'HookForge API',
        version: '1.0.0',
        description:
          'Capture, verify, filter, fan out, sign, retry and replay webhooks.\n\nCreate a project with `POST /api/v1/projects`, then send the returned key as `Authorization: Bearer <key>`.',
      },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs', uiConfig: { docExpansion: 'list', deepLinking: true } });

  app.addHook('onResponse', async (req, reply) => {
    httpRequests.observe(
      { method: req.method, route: req.routeOptions.url ?? 'unmatched', status: String(reply.statusCode) },
      reply.elapsedTime / 1000,
    );
  });

  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'validation_failed',
        message: 'Request is invalid',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    if (err instanceof HttpError) {
      return reply.code(err.statusCode).send({ error: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) });
    }
    const e = err as { statusCode?: number; code?: string; message?: string };
    if (e.statusCode && e.statusCode < 500) {
      return reply.code(e.statusCode).send({ error: e.code?.toLowerCase() ?? 'bad_request', message: e.message });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'internal_error', message: 'Something went wrong', request_id: req.id });
  });

  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: 'not_found', message: `No route for ${req.method} ${req.url.split('?')[0]}` }));

  await app.register(async (api) => managementRoutes(api, ctx), { prefix: '/api/v1' });
  await app.register(async (pub) => publicRoutes(pub, ctx));
  // No-build dashboard: always revalidate (ETag) so a deploy is picked up immediately, even behind CDNs.
  await app.register(fastifyStatic, { root: PUBLIC_DIR, prefix: '/', maxAge: 0, etag: true });

  return app;
}
