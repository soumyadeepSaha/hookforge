import type { FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { Db } from '../db/pool.js';
import type { RealtimeBus } from '../lib/realtime.js';
import type { Authenticator } from './auth.js';

export interface AppContext {
  db: Db;
  config: Config;
  auth: Authenticator;
  bus: RealtimeBus | null;
  /** Optional hook so an in-process worker reacts instantly to new work. */
  nudgeWorker?: () => void;
}

export function baseUrl(ctx: AppContext, req: FastifyRequest): string {
  if (ctx.config.PUBLIC_URL) return ctx.config.PUBLIC_URL.replace(/\/$/, '');
  return `${req.protocol}://${req.host}`;
}
