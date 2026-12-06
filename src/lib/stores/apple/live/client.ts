import { type CryptoKey, SignJWT, importPKCS8 } from 'jose';
import { z } from 'zod';
import type { AppleCredentials, AppleRateLimit } from '@/lib/stores/apple/types';
import { StoreError, isStoreError } from '@/lib/stores/errors';
import { DEFAULT_MAX_ATTEMPTS, type FetchLike, type HttpResponse, backoffDelay, httpRequest } from '@/lib/stores/http';
import { mapAppleError, unexpectedResponse } from './errors';

/**
 * App Store Connect transport (store-adapter.md §1 "Auth"): ES256 team-key JWT, JSON:API documents, `X-Rate-Limit`
 * parsing on every response and `links.next` paging. One client per adapter instance; the registry caches the
 * adapter on runtime().adapterCache per `accountId:secretUpdatedAt`, so the JWT cache below lives there too.
 */

export const APPLE_API_BASE = 'https://api.appstoreconnect.apple.com';
export const JWT_AUDIENCE = 'appstoreconnect-v1';
/** exp = iat + 19 min (Apple rejects lifetimes over 20 min) */
export const JWT_LIFETIME_S = 19 * 60;
/** re-mint when less than 2 min remain */
export const JWT_REMINT_BEFORE_S = 2 * 60;

// ── JSON:API ───────────────────────────────────────────────────────────────────────────────────────────────

const linkageSchema = z.object({ type: z.string(), id: z.string() });
const relationshipSchema = z.object({
  data: z.union([linkageSchema, z.array(linkageSchema), z.null()]).optional(),
  meta: z.object({ paging: z.object({ total: z.number().optional() }).nullish() }).nullish(),
});

export const resourceSchema = z.object({
  type: z.string(),
  id: z.string(),
  attributes: z.record(z.string(), z.unknown()).nullish(),
  relationships: z.record(z.string(), relationshipSchema).nullish(),
});
export type Resource = z.infer<typeof resourceSchema>;

const documentSchema = z.object({
  data: z.union([resourceSchema, z.array(resourceSchema), z.null()]).optional(),
  included: z.array(resourceSchema).optional(),
  links: z.object({ next: z.string().optional() }).nullish(),
});

export interface JsonApiDocument {
  /** primary data, always as a list (a single resource becomes a one-element list) */
  data: Resource[];
  included: Resource[];
  next: string | null;
}

export function parseDocument(op: string, json: unknown): JsonApiDocument {
  const parsed = documentSchema.safeParse(json);
  if (!parsed.success) throw unexpectedResponse(op, parsed.error.issues[0]?.message ?? 'not a JSON:API document');
  const { data, included, links } = parsed.data;
  return {
    data: data == null ? [] : Array.isArray(data) ? data : [data],
    included: included ?? [],
    next: links?.next ?? null,
  };
}

/** Id of a to-one relationship, or null when absent (Apple omits linkage unless the relationship was included). */
export function relId(r: Resource, name: string): string | null {
  const data = r.relationships?.[name]?.data;
  return data && !Array.isArray(data) ? data.id : null;
}

/** Ids of a to-many relationship ([] when absent). */
export function relIds(r: Resource, name: string): string[] {
  const data = r.relationships?.[name]?.data;
  return Array.isArray(data) ? data.map((d) => d.id) : [];
}

/** Total of a to-many relationship as Apple reports it (`meta.paging.total`), or null when it does not say. */
export function relTotal(r: Resource, name: string): number | null {
  return r.relationships?.[name]?.meta?.paging?.total ?? null;
}

/** Index of included resources by `type:id`. */
export function indexIncluded(included: Resource[]): Map<string, Resource> {
  return new Map(included.map((r) => [`${r.type}:${r.id}`, r]));
}

// ── URLs ───────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Tagged template for query strings: interpolated values are percent-encoded, the literal parts are sent as
 * written, so `filter[state]=A,B` goes out exactly as documented (brackets and commas unescaped).
 */
export function qs(strings: TemplateStringsArray, ...values: (string | number)[]): string {
  return strings.reduce((acc, s, i) => acc + s + (i < values.length ? encodeURIComponent(String(values[i])) : ''), '');
}

/** Path segment encoding for ids. */
export const seg = (id: string): string => encodeURIComponent(id);

/** '/v1/apps/123/builds' → '/v1/apps/{id}/builds' (for logs: no ids, no query values). */
export function pathTemplate(path: string): string {
  return path
    .split('/')
    .map((s, i) => (i <= 1 || /^[A-Za-z]+$/.test(s) ? s : '{id}'))
    .join('/');
}

// ── rate limit ─────────────────────────────────────────────────────────────────────────────────────────────

/** `user-hour-lim:3500;user-hour-rem:500;` → { limit: 3500, remaining: 500 }; null if absent or incomplete. */
export function parseRateLimit(header: string | null): AppleRateLimit | null {
  if (!header) return null;
  const pairs = new Map(
    header
      .split(';')
      .map((p) => p.split(':').map((x) => x.trim()))
      .filter((p): p is [string, string] => p.length === 2 && p[0] !== '' && p[1] !== ''),
  );
  const limit = Number(pairs.get('user-hour-lim'));
  const remaining = Number(pairs.get('user-hour-rem'));
  if (!Number.isFinite(limit) || !Number.isFinite(remaining) || !pairs.has('user-hour-lim') || !pairs.has('user-hour-rem')) {
    return null;
  }
  return { limit, remaining };
}

// ── client ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface AppleClientOptions {
  credentials: AppleCredentials;
  fetch?: FetchLike;
  /** ms clock (JWT iat/exp, Retry-After) */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface GetOptions {
  /**
   * default true. false: a 429 is thrown at once (only transient errors are retried). Used by the sync read, because
   * a scheduled Apple sync defers the account on 429 instead of retrying (store-adapter.md §4, sync.md §2).
   */
  retryRateLimit?: boolean;
}

export type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export interface AppleClient {
  /** GET path?query → document */
  get(op: string, path: string, query?: string, opts?: GetOptions): Promise<JsonApiDocument>;
  /** follows a `links.next` URL verbatim */
  getNext(op: string, next: string, opts?: GetOptions): Promise<JsonApiDocument>;
  /** GET and follow every `links.next`; data and included of all pages concatenated */
  getAll(op: string, path: string, query?: string, opts?: GetOptions): Promise<JsonApiDocument>;
  /** mutation, never retried; null for an empty (204) body */
  send(op: string, method: Exclude<Method, 'GET'>, path: string, body?: unknown): Promise<JsonApiDocument | null>;
  /** last `X-Rate-Limit` seen on any response (incl. errors) */
  rateLimit(): AppleRateLimit | null;
  /** the current bearer token (minted or cached) */
  token(): Promise<string>;
}

interface CachedToken {
  jwt: Promise<string>;
  /** unix seconds */
  exp: number;
}

export function createAppleClient(opts: AppleClientOptions): AppleClient {
  const { issuerId, keyId, p8 } = opts.credentials;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = opts.random ?? Math.random;
  let key: Promise<CryptoKey> | null = null;
  let cached: CachedToken | null = null;
  let lastRateLimit: AppleRateLimit | null = null;

  function badKey(cause: unknown): StoreError {
    const message = 'The .p8 key cannot be read: replace the key';
    return new StoreError({ kind: 'auth', store: 'apple', op: 'token', message, details: [{ detail: message }], cause });
  }

  async function mint(iat: number): Promise<string> {
    key ??= importPKCS8(p8, 'ES256');
    let signingKey: CryptoKey;
    try {
      signingKey = await key;
    } catch (e) {
      throw badKey(e);
    }
    return new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: keyId, typ: 'JWT' })
      .setIssuer(issuerId)
      .setAudience(JWT_AUDIENCE)
      .setIssuedAt(iat)
      .setExpirationTime(iat + JWT_LIFETIME_S)
      .sign(signingKey);
  }

  function token(): Promise<string> {
    const nowS = Math.floor(now() / 1000);
    if (cached && cached.exp - nowS > JWT_REMINT_BEFORE_S) return cached.jwt;
    const entry: CachedToken = { jwt: mint(nowS), exp: nowS + JWT_LIFETIME_S };
    cached = entry;
    entry.jwt.catch(() => {
      if (cached === entry) cached = null;
    });
    return entry.jwt;
  }

  function observe(res: HttpResponse): void {
    const rl = parseRateLimit(res.headers.get('x-rate-limit'));
    if (rl) lastRateLimit = rl;
  }

  function mapError(op: string): (res: HttpResponse) => StoreError {
    const map = mapAppleError(op);
    return (res) => {
      observe(res);
      // a rejected token is never reused: the next call mints a fresh one
      if (res.status === 401) cached = null;
      return map(res);
    };
  }

  async function request(
    op: string,
    method: Method,
    url: string,
    template: string,
    body: unknown,
    retry: boolean,
  ): Promise<HttpResponse> {
    const headers = { authorization: `Bearer ${await token()}` };
    const res = await httpRequest(
      { method, url, pathTemplate: template, headers, body },
      { store: 'apple', op, mapError: mapError(op), fetch: opts.fetch, retry, sleep, random, now },
    );
    observe(res);
    return res;
  }

  /** GET with the configured retry policy. */
  async function getUrl(op: string, url: string, template: string, o: GetOptions = {}): Promise<JsonApiDocument> {
    if (o.retryRateLimit !== false) return parseDocument(op, (await request(op, 'GET', url, template, undefined, true)).json);
    // own loop: retry transient errors only, so a 429 surfaces at once
    for (let attempt = 0; ; attempt++) {
      try {
        return parseDocument(op, (await request(op, 'GET', url, template, undefined, false)).json);
      } catch (e) {
        if (!isStoreError(e) || e.kind !== 'transient' || attempt + 1 >= DEFAULT_MAX_ATTEMPTS) throw e;
        await sleep(backoffDelay(attempt, e.retryAfterMs, random));
      }
    }
  }

  function nextUrl(op: string, next: string): { url: string; template: string } {
    let u: URL;
    try {
      u = new URL(next, APPLE_API_BASE);
    } catch {
      throw unexpectedResponse(op, 'invalid links.next');
    }
    // the bearer token is only ever sent to App Store Connect
    if (u.origin !== APPLE_API_BASE) throw unexpectedResponse(op, 'links.next points to another host');
    // an absolute link is followed verbatim (it embeds an opaque cursor)
    return { url: /^https:\/\//.test(next) ? next : u.toString(), template: pathTemplate(u.pathname) };
  }

  const urlOf = (path: string, query?: string) => `${APPLE_API_BASE}${path}${query ? `?${query}` : ''}`;

  const client: AppleClient = {
    get: (op, path, query, o) => getUrl(op, urlOf(path, query), pathTemplate(path), o),

    getNext: (op, next, o) => {
      const { url, template } = nextUrl(op, next);
      return getUrl(op, url, template, o);
    },

    async getAll(op, path, query, o) {
      const first = await client.get(op, path, query, o);
      const out: JsonApiDocument = { data: [...first.data], included: [...first.included], next: null };
      let next = first.next;
      for (let page = 1; next && page < 50; page++) {
        const doc = await client.getNext(op, next, o);
        out.data.push(...doc.data);
        out.included.push(...doc.included);
        next = doc.next;
      }
      return out;
    },

    async send(op, method, path, body) {
      const res = await request(op, method, urlOf(path), pathTemplate(path), body, false);
      return res.json === null ? null : parseDocument(op, res.json);
    },

    rateLimit: () => (lastRateLimit ? { ...lastRateLimit } : null),

    token,
  };
  return client;
}
