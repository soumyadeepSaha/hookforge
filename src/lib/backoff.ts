/**
 * Retry schedule after attempt N fails (N starts at 1). Roughly follows what large webhook
 * providers use: quick retries for blips, then spreading out to ride through longer outages.
 */
const SCHEDULE_SEC = [5, 30, 120, 600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 24 * 3600];

export function retryDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = SCHEDULE_SEC[Math.min(Math.max(attempt, 1), SCHEDULE_SEC.length) - 1]! * 1000;
  // +/- 20% jitter so retries from one outage don't hit the receiver in lockstep.
  const jitter = base * 0.2 * (random() * 2 - 1);
  return Math.round(base + jitter);
}

/** Honour Retry-After (seconds or HTTP date) from 429/503 responses, capped at 24h. */
export function parseRetryAfterMs(value: string | undefined | null, now = Date.now()): number | null {
  if (!value) return null;
  const secs = Number(value);
  let ms: number;
  if (Number.isFinite(secs)) ms = secs * 1000;
  else {
    const at = Date.parse(value);
    if (Number.isNaN(at)) return null;
    ms = at - now;
  }
  if (ms < 0) return 0;
  return Math.min(ms, 24 * 3600 * 1000);
}

/** Status codes worth retrying. Other 4xx mean the receiver rejected the payload for good. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}
