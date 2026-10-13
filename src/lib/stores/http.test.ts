import { describe, expect, it, vi } from 'vitest';
import { createFakeFetch } from '@/test/fake-fetch';
import { StoreError } from './errors';
import { DEFAULT_TIMEOUT_MS, backoffDelay, httpRequest, parseRetryAfter, type HttpOptions, type HttpResponse } from './http';

const BASE = 'https://api.example.test';

function mapError(res: HttpResponse): StoreError {
  const kind = res.status === 429 ? 'rate_limited' : res.status >= 500 ? 'transient' : res.status === 404 ? 'not_found' : 'validation';
  return new StoreError({ kind, store: 'apple', op: 'test', httpStatus: res.status });
}

function opts(fetchFn: HttpOptions['fetch'], extra: Partial<HttpOptions> = {}) {
  const sleeps: number[] = [];
  const o: HttpOptions = {
    store: 'apple',
    op: 'test',
    mapError,
    fetch: fetchFn,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
    now: () => Date.parse('2026-10-12T10:00:00Z'),
    ...extra,
  };
  return { o, sleeps };
}

describe('httpRequest', () => {
  it('returns parsed JSON on 2xx and sends JSON bodies', async () => {
    const ff = createFakeFetch([
      { method: 'POST', path: '/v1/things', body: { a: 1 }, reply: { status: 201, json: { data: { id: 'x' } } } },
    ]);
    const { o } = opts(ff.fetch);
    const res = await httpRequest({ method: 'POST', url: `${BASE}/v1/things`, pathTemplate: '/v1/things', body: { a: 1 } }, o);
    expect(res.status).toBe(201);
    expect(res.json).toEqual({ data: { id: 'x' } });
    expect(ff.calls[0]?.headers['content-type']).toBe('application/json');
    ff.assertDone();
  });

  it('retries a GET on 429 and 5xx with exponential backoff, then succeeds', async () => {
    const ff = createFakeFetch([
      { method: 'GET', path: '/v1/apps', reply: { status: 429 } },
      { method: 'GET', path: '/v1/apps', reply: { status: 503 } },
      { method: 'GET', path: '/v1/apps', reply: { json: { data: [] } } },
    ]);
    const { o, sleeps } = opts(ff.fetch);
    const res = await httpRequest({ method: 'GET', url: `${BASE}/v1/apps?limit=1`, pathTemplate: '/v1/apps' }, o);
    expect(res.json).toEqual({ data: [] });
    expect(sleeps).toEqual([1000, 2000]);
    ff.assertDone();
  });

  it('gives up after 3 attempts and throws the last StoreError', async () => {
    const ff = createFakeFetch([{ method: 'GET', path: '/v1/apps', reply: { status: 500 }, times: 3 }]);
    const { o, sleeps } = opts(ff.fetch);
    await expect(httpRequest({ method: 'GET', url: `${BASE}/v1/apps`, pathTemplate: '/v1/apps' }, o)).rejects.toMatchObject({
      kind: 'transient',
      httpStatus: 500,
    });
    expect(sleeps).toHaveLength(2);
    ff.assertDone();
  });

  it('honours Retry-After in seconds and as an HTTP date', async () => {
    const ff = createFakeFetch([
      { method: 'GET', path: '/x', reply: { status: 429, headers: { 'retry-after': '7' } } },
      { method: 'GET', path: '/x', reply: { status: 429, headers: { 'retry-after': 'Mon, 12 Oct 2026 10:00:03 GMT' } } },
      { method: 'GET', path: '/x', reply: { json: {} } },
    ]);
    const { o, sleeps } = opts(ff.fetch);
    await httpRequest({ method: 'GET', url: `${BASE}/x`, pathTemplate: '/x' }, o);
    expect(sleeps).toEqual([7000, 3000]);
  });

  it('never retries mutations', async () => {
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE'] as const) {
      const ff = createFakeFetch([{ method, path: '/m', reply: { status: 503 } }]);
      const { o, sleeps } = opts(ff.fetch);
      await expect(httpRequest({ method, url: `${BASE}/m`, pathTemplate: '/m' }, o)).rejects.toMatchObject({ kind: 'transient' });
      expect(ff.calls).toHaveLength(1);
      expect(sleeps).toHaveLength(0);
    }
  });

  it('does not retry non-retryable errors', async () => {
    const ff = createFakeFetch([{ method: 'GET', path: '/missing', reply: { status: 404 } }]);
    const { o } = opts(ff.fetch);
    await expect(httpRequest({ method: 'GET', url: `${BASE}/missing`, pathTemplate: '/missing' }, o)).rejects.toMatchObject({ kind: 'not_found' });
    expect(ff.calls).toHaveLength(1);
  });

  it('maps network failures to transient and retries them on GET', async () => {
    const ff = createFakeFetch([
      { method: 'GET', path: '/n', reply: { error: new TypeError('fetch failed') } },
      { method: 'GET', path: '/n', reply: { json: { ok: true } } },
    ]);
    const { o, sleeps } = opts(ff.fetch);
    const res = await httpRequest({ method: 'GET', url: `${BASE}/n`, pathTemplate: '/n' }, o);
    expect(res.json).toEqual({ ok: true });
    expect(sleeps).toHaveLength(1);
  });

  it('aborts after the timeout (default 30 s) with a transient error', async () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(30_000);
    const signals: (AbortSignal | null | undefined)[] = [];
    const hanging: HttpOptions['fetch'] = (_url, init) =>
      new Promise((_resolve, reject) => {
        signals.push(init.signal);
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    const { o } = opts(hanging, { timeoutMs: 20 });
    await expect(httpRequest({ method: 'POST', url: `${BASE}/slow`, pathTemplate: '/slow' }, o)).rejects.toMatchObject({
      kind: 'transient',
      message: 'Request timed out',
    });
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  it('works with fake timers through the default sleep', async () => {
    vi.useFakeTimers();
    try {
      const ff = createFakeFetch([
        { method: 'GET', path: '/t', reply: { status: 502 } },
        { method: 'GET', path: '/t', reply: { json: { ok: 1 } } },
      ]);
      const promise = httpRequest({ method: 'GET', url: `${BASE}/t`, pathTemplate: '/t' }, { store: 'google', op: 'x', mapError, fetch: ff.fetch, random: () => 0 });
      await vi.advanceTimersByTimeAsync(1000);
      await expect(promise).resolves.toMatchObject({ status: 200 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('backoff helpers', () => {
  it('backoffDelay = min(30 s, 1 s·2^n) + jitter, or Retry-After', () => {
    expect(backoffDelay(0, null, () => 0)).toBe(1000);
    expect(backoffDelay(1, undefined, () => 0.999)).toBe(2000 + 499);
    expect(backoffDelay(10, null, () => 0)).toBe(30_000);
    expect(backoffDelay(0, 4500, () => 0.5)).toBe(4500);
  });

  it('parseRetryAfter handles seconds, dates and garbage', () => {
    const now = Date.parse('2026-10-12T10:00:00Z');
    expect(parseRetryAfter('2', now)).toBe(2000);
    expect(parseRetryAfter('Mon, 12 Oct 2026 10:00:10 GMT', now)).toBe(10_000);
    expect(parseRetryAfter('soon', now)).toBeNull();
    expect(parseRetryAfter(null, now)).toBeNull();
  });
});
