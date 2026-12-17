import type { FetchLike } from '@/lib/stores/http';

/**
 * In-memory S3 (path-style, one bucket) for backup tests: PutObject, GetObject, DeleteObject, ListObjectsV2 with
 * paging. It checks that every request is SigV4-signed, not the signature itself (s3.test.ts covers that).
 */
export interface FakeS3 {
  fetch: FetchLike;
  objects: Map<string, { body: Buffer; lastModified: number }>;
  requests: { method: string; key: string; authorization: string }[];
  /** the next request with this method fails with this S3 error code */
  failNext(method: string, status: number, code: string): void;
}

const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function fakeS3(opts: { pageSize?: number; now?: () => number } = {}): FakeS3 {
  const objects = new Map<string, { body: Buffer; lastModified: number }>();
  const requests: FakeS3['requests'] = [];
  const failures: { method: string; status: number; code: string }[] = [];
  const now = opts.now ?? Date.now;
  const pageSize = opts.pageSize ?? 1000;
  const error = (status: number, code: string) =>
    new Response(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>fake ${code}</Message></Error>`, { status });

  const handler: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    const [, , ...rest] = url.pathname.split('/'); // '', bucket, ...key
    const key = rest.map(decodeURIComponent).join('/');
    const authorization = headers.get('authorization') ?? '';
    requests.push({ method, key, authorization });
    if (!authorization.startsWith('AWS4-HMAC-SHA256 ')) return error(403, 'AccessDenied');
    const failure = failures.findIndex((f) => f.method === method);
    if (failure >= 0) {
      const [f] = failures.splice(failure, 1);
      return error(f!.status, f!.code);
    }
    if (method === 'PUT') {
      objects.set(key, { body: Buffer.from(init.body as Uint8Array), lastModified: now() });
      return new Response(null, { status: 200 });
    }
    if (method === 'DELETE') {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    if (method === 'GET' && key === '' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort((a, b) => Number(a > b) - Number(a < b)); // code-unit order, as S3 lists keys
      const start = Number(url.searchParams.get('continuation-token') ?? 0);
      const page = keys.slice(start, start + pageSize);
      const more = start + pageSize < keys.length;
      const contents = page
        .map((k) => {
          const o = objects.get(k)!;
          return `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${new Date(o.lastModified).toISOString()}</LastModified><Size>${o.body.length}</Size></Contents>`;
        })
        .join('');
      return new Response(
        `<?xml version="1.0"?><ListBucketResult><IsTruncated>${more}</IsTruncated>${contents}${more ? `<NextContinuationToken>${start + pageSize}</NextContinuationToken>` : ''}</ListBucketResult>`,
        { status: 200 },
      );
    }
    if (method === 'GET') {
      const o = objects.get(key);
      return o ? new Response(new Uint8Array(o.body), { status: 200 }) : error(404, 'NoSuchKey');
    }
    return error(405, 'MethodNotAllowed');
  };

  return {
    fetch: handler,
    objects,
    requests,
    failNext: (method, status, code) => failures.push({ method, status, code }),
  };
}
