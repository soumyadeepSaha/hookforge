import { pino } from 'pino';
import { Authenticator } from './api/auth.js';
import type { AppContext } from './api/context.js';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { RealtimeBus } from './lib/realtime.js';
import { Maintenance } from './worker/maintenance.js';
import { DeliveryWorker } from './worker/worker.js';

const config = loadConfig();
const log = pino({
  level: config.LOG_LEVEL,
  redact: { paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]'], censor: '[redacted]' },
  ...(config.NODE_ENV === 'development' ? { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:HH:MM:ss' } } } : {}),
});

const db = createPool(config);
await migrate(db, undefined, (m) => log.info(m));

const bus = new RealtimeBus(config.DATABASE_URL, config.DATABASE_SSL, log.child({ component: 'realtime' }));
await bus.start();

const runWeb = config.ROLE === 'web' || config.ROLE === 'all';
const runWorker = config.ROLE === 'worker' || config.ROLE === 'all';

const worker = runWorker ? new DeliveryWorker(db, config, log.child({ component: 'worker' }), bus) : null;
const maintenance = new Maintenance(db, config, log.child({ component: 'maintenance' }));

const ctx: AppContext = { db, config, auth: new Authenticator(db), bus, nudgeWorker: worker ? () => worker.nudge() : undefined };
const app = runWeb ? await buildApp(ctx, log) : null;

worker?.start();
maintenance.start();
if (app) {
  await app.listen({ port: config.PORT, host: config.HOST });
} else if (runWorker) {
  // Worker-only processes still expose health and metrics for orchestration.
  const { default: Fastify } = await import('fastify');
  const { registry } = await import('./metrics.js');
  const ops = Fastify({ loggerInstance: log });
  ops.get('/healthz', { logLevel: 'warn' }, async () => ({ status: 'ok', role: 'worker' }));
  ops.get('/metrics', { logLevel: 'warn' }, async (_req, reply) => reply.type(registry.contentType).send(await registry.metrics()));
  await ops.listen({ port: config.PORT, host: config.HOST });
}
log.info({ role: config.ROLE, port: config.PORT }, 'hookforge is up');

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'shutting down');
  const force = setTimeout(() => {
    log.error('forced exit after timeout');
    process.exit(1);
  }, 30_000);
  force.unref();
  try {
    await app?.close();
    await worker?.stop();
    maintenance.stop();
    await bus.stop();
    await db.end();
    log.info('bye');
    process.exit(0);
  } catch (err) {
    log.error({ err }, 'error during shutdown');
    process.exit(1);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (err) => log.error({ err }, 'unhandled rejection'));
