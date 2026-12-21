import { Agent, request } from 'undici';
import { safeLookup } from '../lib/ssrf.js';

export interface SendResult {
  status: number | null;
  headers: Record<string, string> | null;
  body: string | null;
  durationMs: number;
  error: string | null;
  /** Set when retrying cannot help (e.g. the URL is not allowed). */
  permanent?: boolean;
}

const MAX_RESPONSE_BYTES = 8 * 1024;

export function createAgent(blockPrivate: boolean): Agent {
  return new Agent({
    connections: 64,
    keepAliveTimeout: 10_000,
    connect: blockPrivate ? { lookup: safeLookup as never, timeout: 10_000 } : { timeout: 10_000 },
  });
}

/** POSTs one webhook. Never follows redirects (a 3xx counts as a failure) and never throws. */
export async function sendWebhook(
  agent: Agent,
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<SendResult> {
  const started = performance.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
  try {
    const res = await request(url, {
      method: 'POST',
      headers,
      body,
      dispatcher: agent,
      signal: ac.signal,
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    });
    // Read a bounded prefix of the response body, then drop the rest.
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      const buf = chunk as Buffer;
      if (size < MAX_RESPONSE_BYTES) chunks.push(buf.subarray(0, MAX_RESPONSE_BYTES - size));
      size += buf.length;
      if (size >= MAX_RESPONSE_BYTES) {
        res.body.destroy();
        break;
      }
    }
    const resHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (v !== undefined) resHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    return {
      status: res.statusCode,
      headers: resHeaders,
      body: Buffer.concat(chunks).toString('utf8'),
      durationMs: Math.round(performance.now() - started),
      error: null,
    };
  } catch (err) {
    const e = err as Error & { code?: string; cause?: Error };
    const reason = ac.signal.aborted ? `timed out after ${timeoutMs}ms` : (e.cause?.message ?? e.message ?? String(err));
    const permanent = e.code === 'UNSAFE_URL' || (e.cause as { code?: string } | undefined)?.code === 'UNSAFE_URL';
    return { status: null, headers: null, body: null, durationMs: Math.round(performance.now() - started), error: reason.slice(0, 500), permanent };
  } finally {
    clearTimeout(timer);
  }
}
