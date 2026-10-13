import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { StoreError } from '@/lib/stores/errors';
import type { FetchLike } from '@/lib/stores/http';
import { DOWNLOAD_MAX_ATTEMPTS, fetchBytes, gunzipBytes, urlHost } from './download';

const SIGNED =
  'https://analytics-segments.s3.amazonaws.com/r12-abc/0.csv.gz?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=300&X-Amz-Signature=deadbeefcafe';
const HOST = 'analytics-segments.s3.amazonaws.com';
const noSleep = async () => undefined;

interface Seen {
  url: string;
  headers: Record<string, string>;
}

/** Scripted transport: each call takes the next reply (a Response factory, or an Error to reject with). */
function script(...replies: (() => Response | Error | Promise<Response>)[]) {
  const seen: Seen[] = [];
  const fetchFn: FetchLike = async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    seen.push({ url: input, headers });
    const next = replies.shift();
    if (!next) throw new Error(`unexpected request #${seen.length}`);
    const r = await next();
    if (r instanceof Error) throw r;
    return r;
  };
  return { fetchFn, seen };
}

const bytes = (s: string) => new TextEncoder().encode(s);

async function caught(p: Promise<unknown>): Promise<StoreError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(StoreError);
    return e as StoreError;
  }
  throw new Error('expected a StoreError');
}

/** The serialized error must not carry any part of the pre-signed URL beyond its host. */
function expectHostOnly(e: StoreError) {
  const json = JSON.stringify(e.toJSON());
  expect(json).toContain(HOST);
  for (const secret of ['X-Amz', 'deadbeefcafe', 'r12-abc', '0.csv.gz']) {
    expect(json).not.toContain(secret);
    expect(e.message).not.toContain(secret);
  }
}

const opts = (fetchFn: FetchLike, extra: Partial<Parameters<typeof fetchBytes>[1]> = {}) => ({
  op: 'fetchStats',
  store: 'apple' as const,
  maxBytes: 1024,
  timeoutMs: 1000,
  fetch: fetchFn,
  sleep: noSleep,
  random: () => 0,
  ...extra,
});

describe('fetchBytes', () => {
  it('returns the body bytes and sends no Authorization header unless given', async () => {
    const { fetchFn, seen } = script(() => new Response(bytes('hello')));
    const out = await fetchBytes(SIGNED, opts(fetchFn));
    expect(new TextDecoder().decode(out)).toBe('hello');
    expect(seen[0]?.url).toBe(SIGNED);
    expect(seen[0]?.headers.authorization).toBeUndefined();

    const gcs = script(() => new Response(bytes('x')));
    await fetchBytes('https://storage.googleapis.com/storage/v1/b/b/o/n?alt=media', opts(gcs.fetchFn, { headers: { authorization: 'Bearer t' } }));
    expect(gcs.seen[0]?.headers.authorization).toBe('Bearer t');
  });

  it('retries transient failures twice (network, 5xx), then gives up with a host-only message', async () => {
    const ok = script(
      () => new TypeError(`fetch failed for ${SIGNED}`),
      () => new Response('busy', { status: 503 }),
      () => new Response(bytes('done')),
    );
    expect(new TextDecoder().decode(await fetchBytes(SIGNED, opts(ok.fetchFn)))).toBe('done');
    expect(ok.seen).toHaveLength(3);

    const down = script(
      () => new Response('', { status: 500 }),
      () => new Response('', { status: 502 }),
      () => new Response('', { status: 503 }),
    );
    const e = await caught(fetchBytes(SIGNED, opts(down.fetchFn)));
    expect(down.seen).toHaveLength(DOWNLOAD_MAX_ATTEMPTS);
    expect(e).toMatchObject({ kind: 'transient', httpStatus: 503, store: 'apple', op: 'fetchStats' });
    expectHostOnly(e);

    const net = script(...Array.from({ length: 3 }, () => () => new TypeError(`connect ECONNREFUSED ${SIGNED}`)));
    const ne = await caught(fetchBytes(SIGNED, opts(net.fetchFn)));
    expect(ne.kind).toBe('transient');
    expect(ne.message).toBe(`Network error downloading from ${HOST}`);
    expectHostOnly(ne);
  });

  it('maps 403 (expired pre-signed URL) to permission without retrying, keeping only the host', async () => {
    const { fetchFn, seen } = script(
      () => new Response(`<Error><Code>AccessDenied</Code><Message>Request has expired</Message><Key>r12-abc/0.csv.gz</Key></Error>`, { status: 403 }),
    );
    const e = await caught(fetchBytes(SIGNED, opts(fetchFn)));
    expect(seen).toHaveLength(1);
    expect(e).toMatchObject({ kind: 'permission', httpStatus: 403 });
    expect(e.message).toBe(`Download from ${HOST} failed (HTTP 403)`);
    expectHostOnly(e);
  });

  it('maps statuses by kind: 401 auth, 404 not_found, 429 rate_limited (not retried), 400 unknown', async () => {
    for (const [status, kind] of [
      [401, 'auth'],
      [404, 'not_found'],
      [410, 'not_found'],
      [429, 'rate_limited'],
      [400, 'unknown'],
    ] as const) {
      const { fetchFn, seen } = script(() => new Response('', { status }));
      expect((await caught(fetchBytes(SIGNED, opts(fetchFn)))).kind).toBe(kind);
      expect(seen).toHaveLength(1);
    }
  });

  it('uses mapError when given (GCS JSON errors)', async () => {
    const body = { error: { code: 404, message: 'The specified bucket does not exist.' } };
    const { fetchFn } = script(() => new Response(JSON.stringify(body), { status: 404 }));
    const e = await caught(
      fetchBytes(
        'https://storage.googleapis.com/x',
        opts(fetchFn, {
          store: 'google',
          mapError: (res) =>
            new StoreError({ kind: 'not_found', store: 'google', op: 'fetchStats', code: 'bucket', message: JSON.stringify(res.json), httpStatus: res.status }),
        }),
      ),
    );
    expect(e).toMatchObject({ kind: 'not_found', code: 'bucket', httpStatus: 404 });
    expect(e.message).toContain('The specified bucket does not exist.');
  });

  it('refuses bodies above maxBytes, by Content-Length or while streaming', async () => {
    const declared = script(() => new Response(bytes('x'.repeat(10)), { headers: { 'content-length': '5000' } }));
    const d = await caught(fetchBytes(SIGNED, opts(declared.fetchFn)));
    expect(d).toMatchObject({ kind: 'unknown', code: 'DOWNLOAD_TOO_LARGE' });
    expectHostOnly(d);

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(400));
        c.close();
      },
    });
    const streamed = script(() => new Response(stream));
    expect(await caught(fetchBytes(SIGNED, opts(streamed.fetchFn)))).toMatchObject({ code: 'DOWNLOAD_TOO_LARGE' });
    expect(streamed.seen).toHaveLength(1);

    const exact = script(() => new Response(new Uint8Array(1024)));
    expect((await fetchBytes(SIGNED, opts(exact.fetchFn))).byteLength).toBe(1024);
  });

  it('times out a hanging request as transient (retried)', async () => {
    const hang = () =>
      new Promise<Response>(() => {
        /* never settles; the abort signal rejects the fetch below */
      });
    const fetchFn: FetchLike = (_url, init) =>
      Promise.race([
        hang(),
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
      ]);
    let calls = 0;
    const counting: FetchLike = (u, i) => {
      calls += 1;
      return fetchFn(u, i);
    };
    const e = await caught(fetchBytes(SIGNED, opts(counting, { timeoutMs: 10 })));
    expect(e).toMatchObject({ kind: 'transient', message: `Download from ${HOST} timed out` });
    expect(calls).toBe(DOWNLOAD_MAX_ATTEMPTS);
  });

  it('rejects an unparsable URL without echoing it', async () => {
    const { fetchFn, seen } = script();
    const e = await caught(fetchBytes('not a url?sig=secret', opts(fetchFn)));
    expect(e).toMatchObject({ kind: 'unknown', code: 'INVALID_URL' });
    expect(JSON.stringify(e.toJSON())).not.toContain('secret');
    expect(seen).toHaveLength(0);
    expect(urlHost('https://a.example:8443/p?q=1')).toBe('a.example:8443');
  });
});

describe('gunzipBytes', () => {
  it('round-trips gzip and refuses corrupt data or oversize output', async () => {
    const text = 'Date\tCounts\n2026-10-01\t5\n';
    const out = await gunzipBytes(gzipSync(Buffer.from(text)), { op: 'fetchStats', store: 'apple' });
    expect(new TextDecoder().decode(out)).toBe(text);
    expect(await caught(gunzipBytes(bytes('not gzip'), { op: 'fetchStats', store: 'apple' }))).toMatchObject({
      kind: 'unknown',
      code: 'GZIP_INVALID',
    });
    const big = gzipSync(Buffer.alloc(10_000));
    expect(await caught(gunzipBytes(big, { op: 'fetchStats', store: 'apple', maxOutputBytes: 1000 }))).toMatchObject({
      code: 'GZIP_TOO_LARGE',
    });
  });
});
