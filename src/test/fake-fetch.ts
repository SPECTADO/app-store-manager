import { isDeepStrictEqual } from 'node:util';
import { onTestFinished } from 'vitest';
import type { FetchLike } from '@/lib/stores/http';

/**
 * Scripted HTTP transport for LIVE adapter tests (testing.md §1): request matcher → response. An unexpected
 * request rejects the fetch AND fails the current test (even if the adapter swallows the rejection).
 */

export interface RecordedRequest {
  method: string;
  url: string;
  /** URL pathname, e.g. '/v1/apps/123/betaGroups' */
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  /** parsed JSON body, raw text, or undefined */
  body: unknown;
}

export interface FakeReply {
  status?: number;
  json?: unknown;
  text?: string;
  /** binary body (downloads) */
  bytes?: Uint8Array;
  headers?: Record<string, string>;
  /** reject the fetch instead (network failure / timeout) */
  error?: Error;
}

export interface FakeRoute {
  method: string;
  /** exact pathname or a regex tested against it */
  path: string | RegExp;
  /** every listed key must equal; or a predicate */
  query?: Record<string, string> | ((q: URLSearchParams) => boolean);
  /** deep-equal JSON body, or a predicate */
  body?: unknown;
  reply: FakeReply | ((req: RecordedRequest) => FakeReply | Promise<FakeReply>);
  /** how many requests this route answers (default 1) */
  times?: number;
}

export class UnexpectedRequestError extends Error {
  constructor(readonly request: RecordedRequest) {
    super(`Unexpected request: ${request.method} ${request.path}?${request.query.toString()}`);
    this.name = 'UnexpectedRequestError';
  }
}

export interface FakeFetch {
  fetch: FetchLike;
  calls: RecordedRequest[];
  unexpected: RecordedRequest[];
  /** appends routes to the script */
  on: (...routes: FakeRoute[]) => void;
  /** throws unless every route was consumed and nothing unexpected happened */
  assertDone: () => void;
}

function headersOf(init: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init.headers).forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

function bodyOf(init: RequestInit): unknown {
  if (init.body === undefined || init.body === null) return undefined;
  const text = typeof init.body === 'string' ? init.body : String(init.body);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function matches(route: FakeRoute, req: RecordedRequest): boolean {
  if (route.method.toUpperCase() !== req.method) return false;
  if (typeof route.path === 'string' ? route.path !== req.path : !route.path.test(req.path)) return false;
  if (route.query) {
    if (typeof route.query === 'function') {
      if (!route.query(req.query)) return false;
    } else if (!Object.entries(route.query).every(([k, v]) => req.query.get(k) === v)) {
      return false;
    }
  }
  if (route.body !== undefined) {
    if (typeof route.body === 'function') {
      if (!(route.body as (b: unknown) => boolean)(req.body)) return false;
    } else if (!isDeepStrictEqual(route.body, req.body)) {
      return false;
    }
  }
  return true;
}

function toResponse(reply: FakeReply): Response {
  const status = reply.status ?? 200;
  const headers = new Headers(reply.headers);
  let body: string | Uint8Array<ArrayBuffer> | null = null;
  if (reply.json !== undefined) {
    body = JSON.stringify(reply.json);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
  } else if (reply.text !== undefined) {
    body = reply.text;
  } else if (reply.bytes !== undefined) {
    body = new Uint8Array(reply.bytes);
  }
  // 204/205/304 must not carry a body
  return new Response(status === 204 || status === 205 || status === 304 ? null : body, { status, headers });
}

/**
 * @param ordered true (default): requests must arrive in script order; false: any unconsumed matching route answers.
 */
export function createFakeFetch(routes: FakeRoute[] = [], { ordered = true }: { ordered?: boolean } = {}): FakeFetch {
  const script = routes.map((r) => ({ route: r, left: r.times ?? 1 }));
  const calls: RecordedRequest[] = [];
  const unexpected: RecordedRequest[] = [];

  try {
    onTestFinished(() => {
      if (unexpected.length) throw new UnexpectedRequestError(unexpected[0] as RecordedRequest);
    });
  } catch {
    // created outside a running test (e.g. in beforeAll): rely on assertDone()
  }

  const fetchFn: FetchLike = async (input, init) => {
    const url = new URL(input);
    const req: RecordedRequest = {
      method: (init.method ?? 'GET').toUpperCase(),
      url: input,
      path: url.pathname,
      query: url.searchParams,
      headers: headersOf(init),
      body: bodyOf(init),
    };
    calls.push(req);
    const open = script.filter((s) => s.left > 0);
    const entry = ordered ? (open[0] && matches(open[0].route, req) ? open[0] : undefined) : open.find((s) => matches(s.route, req));
    if (!entry) {
      unexpected.push(req);
      throw new UnexpectedRequestError(req);
    }
    entry.left -= 1;
    const reply = typeof entry.route.reply === 'function' ? await entry.route.reply(req) : entry.route.reply;
    if (reply.error) throw reply.error;
    return toResponse(reply);
  };

  return {
    fetch: fetchFn,
    calls,
    unexpected,
    on: (...more) => {
      script.push(...more.map((r) => ({ route: r, left: r.times ?? 1 })));
    },
    assertDone: () => {
      if (unexpected.length) throw new UnexpectedRequestError(unexpected[0] as RecordedRequest);
      const pending = script.filter((s) => s.left > 0);
      if (pending.length) {
        const list = pending.map((s) => `${s.route.method} ${String(s.route.path)}`).join(', ');
        throw new Error(`Fake fetch routes not consumed: ${list}`);
      }
    },
  };
}
