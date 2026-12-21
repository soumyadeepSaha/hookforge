import { createHmac } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Db } from '../db/pool.js';
import { hashApiKey, safeEqual } from '../lib/crypto.js';
import type { ProjectRow } from '../types.js';
import { HttpError } from './errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    project: ProjectRow;
  }
}

const CACHE_TTL_MS = 30_000;

/** Resolves API keys to projects with a short in-memory cache to keep auth off the hot DB path. */
export class Authenticator {
  private cache = new Map<string, { project: ProjectRow; at: number }>();

  constructor(private readonly db: Db) {}

  async resolve(apiKey: string): Promise<ProjectRow | null> {
    const hash = hashApiKey(apiKey);
    const hit = this.cache.get(hash);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.project;
    const { rows } = await this.db.query<ProjectRow>('SELECT * FROM projects WHERE api_key_hash = $1', [hash]);
    const project = rows[0] ?? null;
    if (project) {
      if (this.cache.size > 5000) this.cache.clear();
      this.cache.set(hash, { project, at: Date.now() });
    }
    return project;
  }

  invalidate(apiKeyHash: string): void {
    this.cache.delete(apiKeyHash);
  }

  async authenticate(req: FastifyRequest): Promise<void> {
    const header = req.headers.authorization;
    const key = header?.startsWith('Bearer ') ? header.slice(7).trim() : (req.headers['x-api-key'] as string | undefined);
    if (!key) throw new HttpError(401, 'unauthorized', 'Missing API key. Send `Authorization: Bearer <key>`.');
    const project = await this.resolve(key);
    if (!project) throw new HttpError(401, 'unauthorized', 'Invalid API key');
    req.project = project;
  }

  // --- Stream tickets: short lived, stateless tokens for EventSource (which cannot send headers),
  //     so the long lived API key never appears in a URL or access log.

  issueTicket(project: ProjectRow, ttlSec = 60): string {
    const exp = Math.floor(Date.now() / 1000) + ttlSec;
    const sig = createHmac('sha256', project.api_key_hash).update(`${project.id}.${exp}`).digest('base64url');
    return `${project.id}.${exp}.${sig}`;
  }

  async redeemTicket(ticket: string): Promise<ProjectRow | null> {
    const [projectId, expStr, sig] = ticket.split('.');
    if (!projectId || !expStr || !sig) return null;
    if (Number(expStr) < Math.floor(Date.now() / 1000)) return null;
    const { rows } = await this.db.query<ProjectRow>('SELECT * FROM projects WHERE id = $1', [projectId]);
    const project = rows[0];
    if (!project) return null;
    const expected = createHmac('sha256', project.api_key_hash).update(`${projectId}.${expStr}`).digest('base64url');
    return safeEqual(sig, expected) ? project : null;
  }
}
