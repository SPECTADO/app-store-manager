import { createHash, createHmac } from 'node:crypto';
import type { FetchLike } from '@/lib/stores/http';
import { utcStamp } from './format';

/**
 * Minimal S3 client (ADR-0022): AWS Signature V4 over fetch, four calls (PutObject, GetObject, ListObjectsV2,
 * DeleteObject). Works with AWS and S3-compatible services (R2, MinIO, Wasabi) through `endpoint` and
 * `forcePathStyle`. Never logs or returns the secret, the signature or request headers.
 */

export interface S3Config {
  /** '' = AWS: https://s3.<region>.amazonaws.com */
  endpoint: string;
  region: string;
  bucket: string;
  forcePathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface S3Object {
  key: string;
  size: number;
  /** ms */
  lastModified: number;
}

export interface S3Client {
  put(key: string, body: Buffer, contentType?: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  /** every object under the prefix (follows continuation tokens) */
  list(prefix: string): Promise<S3Object[]>;
}

/** A failed S3 call; `message` is safe to show (code + S3's message, never a URL with a signature). */
export class S3Error extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: string | null,
  ) {
    super(message);
    this.name = 'S3Error';
  }
}

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const TIMEOUT_MS = 120_000;
/** 1000 pages × 1000 keys; beyond that the listing fails instead of silently returning a partial set */
const MAX_LIST_PAGES = 1000;

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data, 'utf8').digest();

/** RFC 3986 encoding as SigV4 requires (encodeURIComponent leaves !'()* alone). */
export function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Object key → URL path (each segment encoded, slashes kept). */
export function encodeKeyPath(key: string): string {
  return key.split('/').map(uriEncode).join('/');
}

export const amzDate = utcStamp;

export interface SignInput {
  method: string;
  url: URL;
  /** extra headers to sign (lowercase names), besides host / x-amz-date / x-amz-content-sha256 */
  headers?: Record<string, string>;
  payloadSha256: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** ms */
  now: number;
}

/** SigV4 header signing. Returns the headers to send (without host, which fetch sets from the URL). */
export function signRequest(input: SignInput): Record<string, string> {
  const date = amzDate(input.now);
  const day = date.slice(0, 8);
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(input.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
    host: input.url.host,
    'x-amz-content-sha256': input.payloadSha256,
    'x-amz-date': date,
  };
  const names = Object.keys(headers).sort((a, b) => Number(a > b) - Number(a < b)); // SigV4: code-unit order
  const canonicalHeaders = names.map((n) => `${n}:${String(headers[n]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const query = [...input.url.searchParams.entries()]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const canonical = [input.method, input.url.pathname || '/', query, canonicalHeaders, signedHeaders, input.payloadSha256].join('\n');
  const scope = `${day}/${input.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', date, scope, sha256(canonical)].join('\n');
  const kDate = hmac(`AWS4${input.secretAccessKey}`, day);
  const kSigning = hmac(hmac(hmac(kDate, input.region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(toSign, 'utf8').digest('hex');
  const send = Object.fromEntries(Object.entries(headers).filter(([n]) => n !== 'host'));
  return {
    ...send,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s[end - 1] === '/') end--;
  return s.slice(0, end);
}

/** Base URL of the bucket (no trailing slash). Throws S3Error on an unusable endpoint. */
export function bucketUrl(cfg: Pick<S3Config, 'endpoint' | 'region' | 'bucket' | 'forcePathStyle'>): string {
  const raw = cfg.endpoint.trim() || `https://s3.${cfg.region}.amazonaws.com`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new S3Error('The S3 endpoint is not a valid URL', null, 'InvalidEndpoint');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new S3Error('The S3 endpoint must be an http(s) URL', null, 'InvalidEndpoint');
  }
  const base = stripTrailingSlashes(url.pathname);
  return cfg.forcePathStyle
    ? `${url.protocol}//${url.host}${base}/${uriEncode(cfg.bucket)}`
    : `${url.protocol}//${cfg.bucket}.${url.host}${base}`;
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

function tag(xml: string, name: string): string | null {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m?.[1] !== undefined ? decodeXml(m[1]) : null;
}

/** ListObjectsV2 result page. */
export function parseListPage(xml: string): { objects: S3Object[]; next: string | null } {
  const objects: S3Object[] = [];
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const body = m[1] ?? '';
    const key = tag(body, 'Key');
    if (key === null) continue;
    objects.push({ key, size: Number(tag(body, 'Size') ?? 0), lastModified: Date.parse(tag(body, 'LastModified') ?? '') || 0 });
  }
  const truncated = tag(xml, 'IsTruncated') === 'true';
  return { objects, next: truncated ? tag(xml, 'NextContinuationToken') : null };
}

async function failure(op: string, res: Response): Promise<S3Error> {
  const text = await res.text().catch(() => '');
  const code = tag(text, 'Code');
  const message = tag(text, 'Message');
  const detail = [code, message].filter(Boolean).join(': ');
  return new S3Error(`S3 ${op} failed (HTTP ${res.status}${detail ? `, ${detail}` : ''})`, res.status, code);
}

export function createS3Client(cfg: S3Config, opts: { fetch?: FetchLike; now?: () => number } = {}): S3Client {
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const now = opts.now ?? Date.now;
  const base = bucketUrl(cfg);

  async function call(op: string, method: string, url: URL, body?: Buffer, extra: Record<string, string> = {}): Promise<Response> {
    const headers = signRequest({
      method,
      url,
      headers: extra,
      payloadSha256: body ? sha256(body) : EMPTY_SHA256,
      region: cfg.region,
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      now: now(),
    });
    let res: Response;
    try {
      res = await doFetch(url.toString(), {
        method,
        headers,
        // a view, not a copy (Buffer is a Uint8Array; the cast only satisfies BodyInit's ArrayBuffer typing)
        ...(body ? { body: new Uint8Array(body.buffer, body.byteOffset, body.length) as Uint8Array<ArrayBuffer> } : {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      const reason = e instanceof Error && e.name === 'TimeoutError' ? 'timed out' : 'could not connect';
      throw new S3Error(`S3 ${op} ${reason} (${url.host})`, null, 'Network');
    }
    if (!res.ok) throw await failure(op, res);
    return res;
  }

  const objectUrl = (key: string) => new URL(`${base}/${encodeKeyPath(key)}`);

  return {
    async put(key, body, contentType = 'application/octet-stream') {
      const res = await call('upload', 'PUT', objectUrl(key), body, { 'content-type': contentType });
      await res.arrayBuffer().catch(() => undefined);
    },
    async get(key) {
      const res = await call('download', 'GET', objectUrl(key));
      return Buffer.from(await res.arrayBuffer());
    },
    async delete(key) {
      const res = await call('delete', 'DELETE', objectUrl(key));
      await res.arrayBuffer().catch(() => undefined);
    },
    async list(prefix) {
      const all: S3Object[] = [];
      let token: string | null = null;
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const url = new URL(`${base}/`);
        url.searchParams.set('list-type', '2');
        if (prefix) url.searchParams.set('prefix', prefix);
        if (token) url.searchParams.set('continuation-token', token);
        const res = await call('list', 'GET', url);
        const parsed = parseListPage(await res.text());
        all.push(...parsed.objects);
        token = parsed.next;
        if (!token) return all;
      }
      throw new S3Error(`S3 list returned more than ${MAX_LIST_PAGES * 1000} objects under the prefix; use a dedicated prefix`, null, 'TooManyObjects');
    },
  };
}
