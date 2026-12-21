/**
 * A small, safe, Mongo-style filter language for routing events to destinations.
 * No code execution: only a fixed set of operators over JSON values.
 *
 *   { "payload.type": "invoice.paid" }
 *   { "payload.amount": { "$gte": 1000 }, "headers.x-github-event": { "$in": ["push", "release"] } }
 *   { "$or": [ { "payload.env": "prod" }, { "payload.priority": { "$gt": 3 } } ] }
 *
 * The document matched against is `{ payload, headers, query, event_type, source_id, method }`.
 */

export type Filter = Record<string, unknown>;

const OPERATORS = new Set(['$eq', '$ne', '$in', '$nin', '$gt', '$gte', '$lt', '$lte', '$exists', '$contains', '$regex', '$startsWith', '$endsWith', '$not']);
const MAX_DEPTH = 8;
const MAX_REGEX_LEN = 200;

export function getPath(obj: unknown, path: string): unknown {
  if (path === '' || path === '$') return obj;
  let cur: unknown = obj;
  for (const seg of path.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(seg)) cur = cur[Number(seg)];
    else if (typeof cur === 'object') cur = (cur as Record<string, unknown>)[seg];
    else return undefined;
  }
  return cur;
}

export class FilterError extends Error {
  readonly code = 'INVALID_FILTER';
}

/** Validates the filter shape up front so bad filters are rejected at save time, not at delivery. */
export function validateFilter(filter: unknown, depth = 0): asserts filter is Filter {
  if (depth > MAX_DEPTH) throw new FilterError('filter is nested too deeply');
  if (typeof filter !== 'object' || filter === null || Array.isArray(filter)) throw new FilterError('filter must be an object');
  for (const [key, cond] of Object.entries(filter)) {
    if (key === '$and' || key === '$or') {
      if (!Array.isArray(cond) || cond.length === 0) throw new FilterError(`${key} must be a non-empty array`);
      cond.forEach((c) => validateFilter(c, depth + 1));
      continue;
    }
    if (key === '$not') {
      validateFilter(cond, depth + 1);
      continue;
    }
    if (key.startsWith('$')) throw new FilterError(`unknown top-level operator ${key}`);
    if (isOperatorObject(cond)) {
      for (const [op, val] of Object.entries(cond as Record<string, unknown>)) {
        if (!OPERATORS.has(op)) throw new FilterError(`unknown operator ${op}`);
        if ((op === '$in' || op === '$nin') && !Array.isArray(val)) throw new FilterError(`${op} needs an array`);
        if (op === '$regex') {
          if (typeof val !== 'string' || val.length > MAX_REGEX_LEN) throw new FilterError('$regex must be a string up to 200 chars');
          if (/(\([^)]*[+*][^)]*\))[+*{]/.test(val)) throw new FilterError('$regex contains nested quantifiers');
          try {
            new RegExp(val);
          } catch {
            throw new FilterError('$regex is not a valid regular expression');
          }
        }
        if (op === '$not') validateFilter({ [key]: val }, depth + 1);
      }
    }
  }
}

function isOperatorObject(v: unknown): boolean {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => k.startsWith('$'));
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return ka.length === kb.length && ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

function compare(a: unknown, b: unknown): number | null {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  return null;
}

function matchOp(value: unknown, op: string, arg: unknown, fieldPath: string): boolean {
  switch (op) {
    case '$eq':
      return Array.isArray(value) && !Array.isArray(arg) ? value.some((v) => deepEqual(v, arg)) : deepEqual(value, arg);
    case '$ne':
      return !matchOp(value, '$eq', arg, fieldPath);
    case '$in':
      return (arg as unknown[]).some((a) => matchOp(value, '$eq', a, fieldPath));
    case '$nin':
      return !matchOp(value, '$in', arg, fieldPath);
    case '$gt':
    case '$gte':
    case '$lt':
    case '$lte': {
      const c = compare(value, arg);
      if (c === null) return false;
      return op === '$gt' ? c > 0 : op === '$gte' ? c >= 0 : op === '$lt' ? c < 0 : c <= 0;
    }
    case '$exists':
      return (value !== undefined) === Boolean(arg);
    case '$contains':
      if (typeof value === 'string') return typeof arg === 'string' && value.includes(arg);
      if (Array.isArray(value)) return value.some((v) => deepEqual(v, arg));
      return false;
    case '$startsWith':
      return typeof value === 'string' && typeof arg === 'string' && value.startsWith(arg);
    case '$endsWith':
      return typeof value === 'string' && typeof arg === 'string' && value.endsWith(arg);
    case '$regex':
      return typeof value === 'string' && new RegExp(arg as string).test(value.slice(0, 10_000));
    case '$not':
      return !matchField(value, arg, fieldPath);
    default:
      return false;
  }
}

function matchField(value: unknown, cond: unknown, fieldPath: string): boolean {
  if (isOperatorObject(cond)) {
    return Object.entries(cond as Record<string, unknown>).every(([op, arg]) => matchOp(value, op, arg, fieldPath));
  }
  return matchOp(value, '$eq', cond, fieldPath);
}

export function matchesFilter(doc: unknown, filter: Filter | null | undefined): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  return Object.entries(filter).every(([key, cond]) => {
    if (key === '$and') return (cond as Filter[]).every((f) => matchesFilter(doc, f));
    if (key === '$or') return (cond as Filter[]).some((f) => matchesFilter(doc, f));
    if (key === '$not') return !matchesFilter(doc, cond as Filter);
    return matchField(getPath(doc, key), cond, key);
  });
}
