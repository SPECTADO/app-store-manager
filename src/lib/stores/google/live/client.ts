import { JWT } from 'google-auth-library';
import { z } from 'zod';
import { StoreError } from '@/lib/stores/errors';
import { type FetchLike, backoffDelay, DEFAULT_MAX_ATTEMPTS, httpRequest } from '@/lib/stores/http';
import type { GoogleCredentials } from '@/lib/stores/google/types';
import { googleErrorMapper, mapTokenError } from './errors';

/**
 * androidpublisher v3 transport (store-adapter.md §2.1, research §1). A service-account JWT client
 * (google-auth-library) mints and caches the OAuth access token; requests go through the shared httpRequest
 * (GET retried, mutations never). The JWT client lives in this closure only, which the registry caches on
 * runtime().adapterCache together with the adapter (ADR-0003).
 */

export const PLAY_BASE_URL = 'https://androidpublisher.googleapis.com/androidpublisher/v3/';
export const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

/** Returns a bearer token; may throw raw library errors (mapped by mapTokenError). */
export type TokenProvider = () => Promise<string | null | undefined>;

export interface PlayClientOptions {
  credentials: GoogleCredentials;
  fetch?: FetchLike;
  /** tests: replaces the google-auth-library JWT client */
  tokenProvider?: TokenProvider;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface PlayRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** relative to PLAY_BASE_URL, path params already encoded with seg() */
  path: string;
  /** for logs: e.g. 'applications/{pkg}/edits/{editId}/tracks/{track}' */
  pathTemplate: string;
  query?: Record<string, string>;
  body?: unknown;
  /** addresses an existing edit: 409 / stale-edit errors map to edit_invalid */
  editScoped?: boolean;
}

export interface PlayClient {
  /** a valid access token (cached by the JWT client); throws StoreError auth / transient / rate_limited */
  accessToken(op: string): Promise<string>;
  /** parsed JSON body (null when empty); throws StoreError */
  request(op: string, req: PlayRequest): Promise<unknown>;
}

const serviceAccountSchema = z.object({
  client_email: z.string().min(1),
  private_key: z.string().min(1),
  private_key_id: z.string().optional(),
});

/** Encodes one path parameter (package name, track, edit id). */
export function seg(value: string): string {
  return encodeURIComponent(value);
}

function badKey(op: string, detail: string): StoreError {
  return new StoreError({ kind: 'auth', store: 'google', op, message: detail, code: 'invalid_key', details: [{ code: 'invalid_key', detail }] });
}

function withOp(e: StoreError, op: string): StoreError {
  if (e.op === op) return e;
  return new StoreError({
    kind: e.kind,
    store: e.store,
    op,
    message: e.message,
    httpStatus: e.httpStatus,
    code: e.code,
    details: e.details,
    retryAfterMs: e.retryAfterMs,
  });
}

/**
 * google-auth-library JWT client over the service-account JSON, built on first use. With `fetch`, the token request
 * (POST https://oauth2.googleapis.com/token) goes through it too, so fake-fetch tests cover the real library path.
 * `scopes` defaults to PLAY_SCOPE alone; the usage-stats storage token (gcs.ts) is a separate provider with its own
 * read-only scope, so neither token ever carries the other's scope (docs/design/stats.md §3).
 */
export function serviceAccountTokenProvider(
  credentials: GoogleCredentials,
  fetchFn?: FetchLike,
  scopes: readonly string[] = [PLAY_SCOPE],
): TokenProvider {
  let client: JWT | null = null;
  return async () => {
    if (!client) {
      let json: unknown;
      try {
        json = JSON.parse(credentials.serviceAccountJson);
      } catch {
        throw badKey('token', 'The service account JSON cannot be parsed: replace the key');
      }
      const sa = serviceAccountSchema.safeParse(json);
      if (!sa.success) throw badKey('token', 'The service account JSON lacks client_email or private_key: replace the key');
      const fetchImplementation: typeof fetch | undefined = fetchFn
        ? (input, init) => fetchFn(input instanceof Request ? input.url : String(input), init ?? {})
        : undefined;
      client = new JWT({
        email: sa.data.client_email,
        key: sa.data.private_key,
        keyId: sa.data.private_key_id,
        scopes: [...scopes],
        transporterOptions: fetchImplementation ? { fetchImplementation } : undefined,
      });
    }
    const { token } = await client.getAccessToken();
    return token;
  };
}

export function createPlayClient(opts: PlayClientOptions): PlayClient {
  const provider = opts.tokenProvider ?? serviceAccountTokenProvider(opts.credentials, opts.fetch);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = opts.random ?? Math.random;

  // The token fetch retries like a GET (store-adapter.md §4).
  async function accessToken(op: string): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      let error: StoreError;
      try {
        const token = await provider();
        if (token) return token;
        error = new StoreError({
          kind: 'auth',
          store: 'google',
          op,
          message: 'The token endpoint returned no access token',
          details: [{ detail: 'The token endpoint returned no access token' }],
        });
      } catch (e) {
        error = e instanceof StoreError ? withOp(e, op) : mapTokenError(op, e);
      }
      if (!error.retryable || attempt + 1 >= DEFAULT_MAX_ATTEMPTS) throw error;
      await sleep(backoffDelay(attempt, error.retryAfterMs, random));
    }
  }

  async function request(op: string, req: PlayRequest): Promise<unknown> {
    const token = await accessToken(op);
    const url = new URL(req.path, PLAY_BASE_URL);
    for (const [k, v] of Object.entries(req.query ?? {})) url.searchParams.set(k, v);
    const res = await httpRequest(
      {
        method: req.method,
        url: url.toString(),
        pathTemplate: req.pathTemplate,
        headers: { authorization: `Bearer ${token}` },
        body: req.body,
      },
      {
        store: 'google',
        op,
        mapError: googleErrorMapper(op, { editScoped: req.editScoped }),
        fetch: opts.fetch,
        sleep,
        random,
      },
    );
    return res.json;
  }

  return { accessToken, request };
}
