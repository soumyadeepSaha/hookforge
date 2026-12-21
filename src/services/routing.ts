import { getPath, matchesFilter } from '../lib/filter.js';
import type { DestinationRow } from '../types.js';

/** `*` matches everything, `invoice.*` matches `invoice.paid` and `invoice.line.created`. */
export function eventTypeMatches(patterns: string[], eventType: string | null): boolean {
  if (patterns.length === 0) return true;
  return patterns.some((p) => {
    if (p === '*') return true;
    if (eventType === null) return false;
    if (p.endsWith('.*')) return eventType.startsWith(p.slice(0, -1));
    return p === eventType;
  });
}

export interface RoutableEvent {
  source_id: string | null;
  event_type: string | null;
  payload: unknown;
  headers: Record<string, string>;
  query: Record<string, unknown>;
  method: string;
}

export function destinationAccepts(dest: Pick<DestinationRow, 'enabled' | 'source_ids' | 'event_types' | 'filter'>, ev: RoutableEvent): boolean {
  if (!dest.enabled) return false;
  if (dest.source_ids.length > 0 && (!ev.source_id || !dest.source_ids.includes(ev.source_id))) return false;
  if (!eventTypeMatches(dest.event_types, ev.event_type)) return false;
  try {
    return matchesFilter(ev, dest.filter);
  } catch {
    return false;
  }
}

const TYPE_HEADERS = ['x-github-event', 'x-gitlab-event', 'x-shopify-topic', 'x-event-type', 'x-webhook-event', 'x-event-key', 'x-hook-event'];
const TYPE_FIELDS = ['type', 'event_type', 'eventType', 'event', 'topic', 'action'];

/** Derives a useful event type for an inbound webhook: explicit path, well known headers, then common fields. */
export function deriveEventType(payload: unknown, headers: Record<string, string>, explicitPath: string | null): string | null {
  const asType = (v: unknown) => (typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : null);
  if (explicitPath) return asType(getPath(payload, explicitPath));
  for (const h of TYPE_HEADERS) {
    const v = asType(headers[h]);
    if (v) {
      const action = h === 'x-github-event' ? asType(getPath(payload, 'action')) : null;
      return action ? `${v}.${action}` : v;
    }
  }
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    for (const f of TYPE_FIELDS) {
      const v = asType((payload as Record<string, unknown>)[f]);
      if (v) return v;
    }
  }
  return null;
}
