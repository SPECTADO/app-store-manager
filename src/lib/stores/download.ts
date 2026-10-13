import { promisify } from 'node:util';
import { gunzip as gunzipCallback } from 'node:zlib';
import { log } from '@/lib/log';
import { StoreError, type StoreErrorKind, type StoreName } from '@/lib/stores/errors';
import { type FetchLike, type HttpResponse, backoffDelay } from '@/lib/stores/http';

/**
 * Binary downloads for usage stats (docs/design/stats.md §3): Apple report segments (pre-signed S3 URLs, fetched
 * without an Authorization header) and GCS objects (`alt=media`, with the caller's bearer header). Pre-signed URLs
 * are credentials: error messages and logs carry the HOST only, never the path or query, so they cannot reach logs,
 * the audit log or `app_stats.error`. Transient failures (network, timeout, 408, 5xx) are retried twice.
 */

const MIB = 1024 * 1024;
/** Apple report segment cap (compressed). */
export const APPLE_SEGMENT_MAX_BYTES = 50 * MIB;
/** GCS statistics object cap. */
export const GCS_OBJECT_MAX_BYTES = 32 * MIB;
/** gunzip output cap. */
export const GUNZIP_MAX_OUTPUT_BYTES = 256 * MIB;
export const DOWNLOAD_TIMEOUT_MS = 60_000;
/** 1 attempt + 2 retries of transient failures */
export const DOWNLOAD_MAX_ATTEMPTS = 3;

export interface FetchBytesOptions {
  /** adapter method name, carried into StoreError.op */
  op: string;
  store: StoreName;
  /** e.g. the GCS bearer token; never set for pre-signed Apple segment URLs */
  headers?: Record<string, string>;
  /** a larger body (Content-Length or streamed) fails with code DOWNLOAD_TOO_LARGE */
  maxBytes: number;
  /** per attempt, covering the body read; default DOWNLOAD_TIMEOUT_MS */
  timeoutMs?: number;
  fetch?: FetchLike;
  /**
   * maps a non-2xx response (e.g. googleErrorMapper for GCS); default: by status (401 auth, 403 permission, 404/410
   * not_found, 429 rate_limited, 408/5xx transient, else unknown) with a host-only message
   */
  mapError?: (res: HttpResponse) => StoreError;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The URL's host, or a placeholder for an unparsable URL (never the URL itself). */
export function urlHost(url: string): string {
  try {
    return new URL(url).host || 'unknown host';
  } catch {
    return 'invalid URL';
  }
}

function fail(opts: FetchBytesOptions, kind: StoreErrorKind, message: string, extra: { httpStatus?: number; code?: string } = {}) {
  return new StoreError({
    kind,
    store: opts.store,
    op: opts.op,
    message,
    httpStatus: extra.httpStatus,
    code: extra.code,
    details: [{ detail: message, ...(extra.code ? { code: extra.code } : {}) }],
  });
}

function kindOfStatus(status: number): StoreErrorKind {
  if (status === 401) return 'auth';
  if (status === 403) return 'permission';
  if (status === 404 || status === 410) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status >= 500) return 'transient';
  return 'unknown';
}

class TooLarge extends Error {}

async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new TooLarge();
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new TooLarge();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** Error bodies are small: read at most 64 KiB of text for mapError. */
async function readErrorBody(res: Response): Promise<{ text: string; json: unknown }> {
  let text = '';
  try {
    text = new TextDecoder().decode(await readCapped(res, 64 * 1024));
  } catch {
    text = '';
  }
  try {
    return { text, json: text ? (JSON.parse(text) as unknown) : null };
  } catch {
    return { text, json: null };
  }
}

async function attemptOnce(url: string, host: string, opts: FetchBytesOptions): Promise<Uint8Array> {
  const fetchFn: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const now = opts.now ?? Date.now;
  const started = now();
  const signal = AbortSignal.timeout(opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
  const timedOut = (e: unknown) =>
    signal.aborted || (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'));
  let res: Response;
  try {
    res = await fetchFn(url, { method: 'GET', headers: { ...opts.headers }, signal });
  } catch (e) {
    const t = timedOut(e);
    log.warn('store download failed', { store: opts.store, op: opts.op, host, timedOut: t });
    throw fail(opts, 'transient', t ? `Download from ${host} timed out` : `Network error downloading from ${host}`);
  }
  if (res.status < 200 || res.status >= 300) {
    const body = await readErrorBody(res);
    log.warn('store download failed', { store: opts.store, op: opts.op, host, status: res.status });
    if (opts.mapError) throw opts.mapError({ status: res.status, headers: res.headers, ...body });
    throw fail(opts, kindOfStatus(res.status), `Download from ${host} failed (HTTP ${res.status})`, { httpStatus: res.status });
  }
  try {
    const bytes = await readCapped(res, opts.maxBytes);
    log.debug('store download', { store: opts.store, op: opts.op, host, status: res.status, bytes: bytes.byteLength, ms: now() - started });
    return bytes;
  } catch (e) {
    if (e instanceof TooLarge) {
      const mib = Math.round((opts.maxBytes / MIB) * 10) / 10;
      throw fail(opts, 'unknown', `Download from ${host} is larger than ${mib} MiB`, { code: 'DOWNLOAD_TOO_LARGE' });
    }
    const t = timedOut(e);
    log.warn('store download failed', { store: opts.store, op: opts.op, host, timedOut: t, phase: 'body' });
    throw fail(opts, 'transient', t ? `Download from ${host} timed out` : `Network error downloading from ${host}`);
  }
}

/** GET `url` → body bytes. Throws StoreError only; transient failures are retried twice with backoff. */
export async function fetchBytes(url: string, opts: FetchBytesOptions): Promise<Uint8Array> {
  const host = urlHost(url);
  if (host === 'invalid URL') throw fail(opts, 'unknown', 'Invalid download URL', { code: 'INVALID_URL' });
  const maxAttempts = opts.maxAttempts ?? DOWNLOAD_MAX_ATTEMPTS;
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  for (let attempt = 0; ; attempt++) {
    try {
      return await attemptOnce(url, host, opts);
    } catch (e) {
      if (!(e instanceof StoreError)) throw e;
      if (e.kind !== 'transient' || attempt + 1 >= maxAttempts) throw e;
      await sleep(backoffDelay(attempt, null, random));
    }
  }
}

const gunzipAsync = promisify(gunzipCallback);

export interface GunzipOptions {
  op: string;
  store: StoreName;
  /** default GUNZIP_MAX_OUTPUT_BYTES */
  maxOutputBytes?: number;
}

/** Decompresses a gzip body. Corrupt data or an output above the cap → StoreError unknown (code GZIP_INVALID / GZIP_TOO_LARGE). */
export async function gunzipBytes(bytes: Uint8Array, opts: GunzipOptions): Promise<Uint8Array> {
  const maxOutputLength = opts.maxOutputBytes ?? GUNZIP_MAX_OUTPUT_BYTES;
  try {
    const out = await gunzipAsync(bytes, { maxOutputLength });
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  } catch (e) {
    const tooLarge = e instanceof RangeError || (e instanceof Error && 'code' in e && e.code === 'ERR_BUFFER_TOO_LARGE');
    const message = tooLarge
      ? `Decompressed report is larger than ${Math.round(maxOutputLength / MIB)} MiB`
      : 'Report file is not valid gzip';
    throw new StoreError({
      kind: 'unknown',
      store: opts.store,
      op: opts.op,
      message,
      code: tooLarge ? 'GZIP_TOO_LARGE' : 'GZIP_INVALID',
      details: [{ detail: message, code: tooLarge ? 'GZIP_TOO_LARGE' : 'GZIP_INVALID' }],
    });
  }
}
