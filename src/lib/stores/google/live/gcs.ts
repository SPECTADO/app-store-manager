import { z } from 'zod';
import { GCS_OBJECT_MAX_BYTES, fetchBytes } from '@/lib/stores/download';
import { StoreError } from '@/lib/stores/errors';
import type { GoogleCredentials } from '@/lib/stores/google/types';
import { type FetchLike, type HttpResponse, httpRequest } from '@/lib/stores/http';
import { type TokenProvider, createPlayClient, serviceAccountTokenProvider } from './client';
import { googleErrorMapper } from './errors';

/**
 * Cloud Storage JSON API v1, read-only, for the Play statistics export (docs/design/stats.md §3;
 * google-play-reporting.md "Gap fill: Google GCS access"). It mints its OWN token for the same service account with
 * GCS_READ_SCOPE only: the androidpublisher token (client.ts, PLAY_SCOPE alone) never gains storage access and
 * this token never gains Play access. This is the only file that names the storage scope (tests/guards.test.ts).
 *
 * Calls: objects.list `GET storage/v1/b/{bucket}/o?prefix=…&fields=items(name,generation,size),nextPageToken` and
 * objects.get `GET storage/v1/b/{bucket}/o/{encodeURIComponent(name)}?alt=media` (via stores/download.ts: size
 * cap, host-only error messages). Errors go through googleErrorMapper (403 permission, 404 not_found, 429
 * rate_limited, 5xx transient). A 404 on the download (object gone after the listing) carries code
 * GCS_OBJECT_NOT_FOUND, so it is never mistaken for a missing bucket.
 */

export const GCS_READ_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_only';
export const GCS_BASE_URL = 'https://storage.googleapis.com/storage/v1/';
export const GCS_LIST_FIELDS = 'items(name,generation,size),nextPageToken';
/** code of a download 404 (the object vanished between list and get) */
export const GCS_OBJECT_NOT_FOUND = 'GCS_OBJECT_NOT_FOUND';
/** objects.list pages per call; a month prefix lists ≤ 7 objects, so more pages mean a wrong prefix */
const MAX_LIST_PAGES = 10;

export interface GcsObject {
  name: string;
  /** int64 as a decimal string */
  generation: string;
  size: number | null;
}

export interface GcsClientOptions {
  credentials: GoogleCredentials;
  fetch?: FetchLike;
  /** tests: replaces the read-only storage token fetch */
  tokenProvider?: TokenProvider;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface GcsClient {
  /** a valid read-only storage token (cached by its own JWT client); throws StoreError */
  accessToken(op: string): Promise<string>;
  /** every object whose name starts with `prefix` */
  listObjects(op: string, bucket: string, prefix: string): Promise<GcsObject[]>;
  /** the object's bytes (`alt=media`), capped at GCS_OBJECT_MAX_BYTES */
  download(op: string, bucket: string, name: string): Promise<Uint8Array>;
}

const int64 = z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).transform((v) => String(v));
const listSchema = z.object({
  items: z
    .array(
      z.object({
        name: z.string().min(1),
        generation: int64,
        size: int64.optional(),
      }),
    )
    .optional(),
  nextPageToken: z.string().optional(),
});

function bucketUrl(bucket: string): string {
  return `${GCS_BASE_URL}b/${encodeURIComponent(bucket)}/o`;
}

export function createGcsClient(opts: GcsClientOptions): GcsClient {
  // The token half of the Play client is generic (retry + mapTokenError); it is fed the storage-scoped provider
  // and its `request` (androidpublisher base URL) is never used here.
  const tokens = createPlayClient({
    credentials: opts.credentials,
    fetch: opts.fetch,
    tokenProvider: opts.tokenProvider ?? serviceAccountTokenProvider(opts.credentials, opts.fetch, [GCS_READ_SCOPE]),
    sleep: opts.sleep,
    random: opts.random,
  });

  async function listObjects(op: string, bucket: string, prefix: string): Promise<GcsObject[]> {
    const out: GcsObject[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const token = await tokens.accessToken(op);
      const url = new URL(bucketUrl(bucket));
      url.searchParams.set('prefix', prefix);
      url.searchParams.set('fields', GCS_LIST_FIELDS);
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const res = await httpRequest(
        { method: 'GET', url: url.toString(), pathTemplate: 'storage/v1/b/{bucket}/o', headers: { authorization: `Bearer ${token}` } },
        { store: 'google', op, mapError: googleErrorMapper(op), fetch: opts.fetch, sleep: opts.sleep, random: opts.random },
      );
      const parsed = listSchema.safeParse(res.json ?? {});
      if (!parsed.success) {
        const detail = 'Unexpected response from Cloud Storage (objects.list)';
        throw new StoreError({ kind: 'unknown', store: 'google', op, message: detail, details: [{ detail }] });
      }
      for (const item of parsed.data.items ?? []) {
        if (!item.name.startsWith(prefix)) continue;
        out.push({ name: item.name, generation: item.generation, size: item.size === undefined ? null : Number(item.size) });
      }
      pageToken = parsed.data.nextPageToken;
      if (!pageToken) return out;
    }
    return out;
  }

  async function download(op: string, bucket: string, name: string): Promise<Uint8Array> {
    const token = await tokens.accessToken(op);
    const mapGoogle = googleErrorMapper(op);
    const mapError = (res: HttpResponse): StoreError => {
      const e = mapGoogle(res);
      if (e.kind !== 'not_found') return e;
      const detail = 'The statistics file disappeared from the bucket after it was listed; it is read again next run';
      return new StoreError({
        kind: 'not_found',
        store: 'google',
        op,
        message: detail,
        httpStatus: e.httpStatus,
        code: GCS_OBJECT_NOT_FOUND,
        details: [{ code: GCS_OBJECT_NOT_FOUND, detail }],
      });
    };
    return fetchBytes(`${bucketUrl(bucket)}/${encodeURIComponent(name)}?alt=media`, {
      op,
      store: 'google',
      headers: { authorization: `Bearer ${token}` },
      maxBytes: GCS_OBJECT_MAX_BYTES,
      fetch: opts.fetch,
      mapError,
      sleep: opts.sleep,
      random: opts.random,
    });
  }

  return { accessToken: tokens.accessToken, listObjects, download };
}
