import { log } from '@/lib/log';
import { StoreError, type StoreName } from '@/lib/stores/errors';

/**
 * Shared HTTP transport for the LIVE adapters (store-adapter.md §4). GETs (and token fetches) retry `transient` and
 * `rate_limited` with exponential backoff honouring Retry-After; mutations are never retried. Logs carry method,
 * path template, status and ms only: never query values, bodies or tokens.
 */

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
  /** for logs, e.g. '/v1/betaGroups/{id}/relationships/betaTesters' */
  pathTemplate: string;
  headers?: Record<string, string>;
  /** JSON-serialized when not a string */
  body?: unknown;
}

export interface HttpResponse {
  status: number;
  headers: Headers;
  /** parsed JSON, or null for an empty / non-JSON body */
  json: unknown;
  text: string;
}

export interface HttpOptions {
  store: StoreName;
  /** adapter method name, carried into StoreError.op */
  op: string;
  /** maps a non-2xx response to a StoreError (apple/live/errors.ts, google/live/errors.ts) */
  mapError: (res: HttpResponse) => StoreError;
  fetch?: FetchLike;
  /** default: true for GET, false otherwise */
  retry?: boolean;
  maxAttempts?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_ATTEMPTS = 3;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Retry-After as seconds or an HTTP date → ms (null if absent or unparsable). */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** min(30 s, 1 s·2^n) + rand(0..500 ms), or Retry-After when the store sent one. */
export function backoffDelay(attempt: number, retryAfterMs: number | null | undefined, random: () => number): number {
  if (retryAfterMs !== null && retryAfterMs !== undefined) return Math.min(retryAfterMs, 60_000);
  return Math.min(30_000, 1000 * 2 ** attempt) + Math.floor(random() * 500);
}

async function readBody(res: Response): Promise<{ text: string; json: unknown }> {
  const text = await res.text();
  if (!text) return { text, json: null };
  try {
    return { text, json: JSON.parse(text) as unknown };
  } catch {
    return { text, json: null };
  }
}

function networkError(opts: HttpOptions, e: unknown, timedOut: boolean): StoreError {
  const message = timedOut ? 'Request timed out' : 'Network error';
  return new StoreError({
    kind: 'transient',
    store: opts.store,
    op: opts.op,
    message,
    details: [{ detail: message }],
    cause: e,
  });
}

async function attemptOnce(req: HttpRequest, opts: HttpOptions): Promise<HttpResponse> {
  const fetchFn: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const headers: Record<string, string> = { accept: 'application/json', ...req.headers };
  let body: string | undefined;
  if (req.body !== undefined) {
    body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body);
    headers['content-type'] ??= 'application/json';
  }
  const signal = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const started = (opts.now ?? Date.now)();
  let res: Response;
  try {
    res = await fetchFn(req.url, { method: req.method, headers, body, signal });
  } catch (e) {
    const timedOut = signal.aborted || (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'));
    log.warn('store http failed', { store: opts.store, method: req.method, path: req.pathTemplate, timedOut });
    throw networkError(opts, e, timedOut);
  }
  const { text, json } = await readBody(res);
  log.debug('store http', {
    store: opts.store,
    method: req.method,
    path: req.pathTemplate,
    status: res.status,
    ms: (opts.now ?? Date.now)() - started,
  });
  return { status: res.status, headers: res.headers, json, text };
}

/** Sends one request; resolves on 2xx, throws StoreError otherwise (after retries for GET). */
export async function httpRequest(req: HttpRequest, opts: HttpOptions): Promise<HttpResponse> {
  const retry = opts.retry ?? req.method === 'GET';
  const maxAttempts = retry ? (opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS) : 1;
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  const now = opts.now ?? Date.now;

  for (let attempt = 0; ; attempt++) {
    let error: StoreError;
    try {
      const res = await attemptOnce(req, opts);
      if (res.status >= 200 && res.status < 300) return res;
      error = opts.mapError(res);
      if (error.retryAfterMs === undefined) {
        const ra = parseRetryAfter(res.headers.get('retry-after'), now());
        if (ra !== null) {
          error = new StoreError({
            kind: error.kind,
            store: error.store,
            op: error.op,
            message: error.message,
            httpStatus: error.httpStatus,
            code: error.code,
            details: error.details,
            progress: error.progress,
            retryAfterMs: ra,
          });
        }
      }
    } catch (e) {
      if (!(e instanceof StoreError)) throw e;
      error = e;
    }
    if (!error.retryable || attempt + 1 >= maxAttempts) throw error;
    await sleep(backoffDelay(attempt, error.retryAfterMs, random));
  }
}
