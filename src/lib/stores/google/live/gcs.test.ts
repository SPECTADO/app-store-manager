import { generateKeyPairSync } from 'node:crypto';
import { decodeJwt } from 'jose';
import { describe, expect, it } from 'vitest';
import { GCS_OBJECT_MAX_BYTES } from '@/lib/stores/download';
import { isStoreError } from '@/lib/stores/errors';
import type { GoogleCredentials } from '@/lib/stores/google/types';
import { type RecordedRequest, createFakeFetch } from '@/test/fake-fetch';
import { statsFixtureJson } from '@/test/stats-fixtures';
import { createLiveGoogleStore } from './adapter';
import { PLAY_SCOPE } from './client';
import { GCS_BASE_URL, GCS_LIST_FIELDS, GCS_OBJECT_NOT_FOUND, GCS_READ_SCOPE, createGcsClient } from './gcs';

const TOKEN_PATH = '/token';
const BUCKET = 'pubsite_prod_rev_01234567890123456789';
const LIST_PATH = `/storage/v1/b/${BUCKET}/o`;
const PREFIX = 'stats/installs/installs_com.acme.tickets_202609';
const OBJECT = `${PREFIX}_overview.csv`;
const noSleep = async () => undefined;

function serviceAccount(): GoogleCredentials {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const json = {
    type: 'service_account',
    client_email: 'sm-test@example.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    private_key_id: 'k1',
  };
  return { clientEmail: json.client_email, serviceAccountJson: JSON.stringify(json) };
}

const tokenReply = (token: string) => ({ json: { access_token: token, expires_in: 3600, token_type: 'Bearer' } });
const scopeOf = (req: RecordedRequest | undefined) => decodeJwt(new URLSearchParams(String(req?.body)).get('assertion') ?? '').scope;

describe('GCS client: a separate read-only storage token', () => {
  it('the storage scope is the read-only Cloud Storage scope', () => {
    expect(GCS_READ_SCOPE.startsWith('https://www.googleapis.com/auth/')).toBe(true);
    expect(GCS_READ_SCOPE.endsWith('.read_only')).toBe(true);
    expect(GCS_READ_SCOPE).not.toBe(PLAY_SCOPE);
  });

  it('LIVE adapter: Play calls use a JWT with androidpublisher only; stats calls a second JWT with the storage scope only', async () => {
    const creds = serviceAccount();
    const ff = createFakeFetch([
      { method: 'POST', path: TOKEN_PATH, reply: tokenReply('ya29.play') },
      { method: 'POST', path: TOKEN_PATH, reply: tokenReply('ya29.storage') },
      { method: 'GET', path: LIST_PATH, reply: { json: {} } },
    ]);
    const store = createLiveGoogleStore({ credentials: creds, accountId: 'acc-g', fetch: ff.fetch, sleep: noSleep });
    await store.testConnection();
    const result = await store.fetchStats({ pkg: 'com.acme.tickets', bucket: BUCKET, months: ['202609'], known: {} });
    ff.assertDone();
    expect(result.months).toEqual([{ month: '202609', object: null, file: null, generation: null, changed: false, rows: [] }]);

    expect(scopeOf(ff.calls[0])).toBe(PLAY_SCOPE); // unchanged: the Play token never carries the storage scope
    expect(scopeOf(ff.calls[1])).toBe(GCS_READ_SCOPE); // and the storage token carries nothing else
    expect(decodeJwt(new URLSearchParams(String(ff.calls[1]?.body)).get('assertion') ?? '').iss).toBe(creds.clientEmail);
    expect(ff.calls[2]?.headers.authorization).toBe('Bearer ya29.storage');
  });

  it('the storage token is cached by its own JWT client (one token request for several calls)', async () => {
    const ff = createFakeFetch([
      { method: 'POST', path: TOKEN_PATH, reply: tokenReply('ya29.storage') },
      { method: 'GET', path: LIST_PATH, reply: { json: {} }, times: 2 },
    ]);
    const gcs = createGcsClient({ credentials: serviceAccount(), fetch: ff.fetch, sleep: noSleep });
    await gcs.listObjects('fetchStats', BUCKET, PREFIX);
    await gcs.listObjects('fetchStats', BUCKET, PREFIX);
    ff.assertDone();
    expect(ff.calls[2]?.headers.authorization).toBe('Bearer ya29.storage');
  });

  it('a token failure maps like the Play token (invalid_grant → auth, never retried)', async () => {
    const ff = createFakeFetch([
      { method: 'POST', path: TOKEN_PATH, reply: { status: 400, json: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } } },
    ]);
    const gcs = createGcsClient({ credentials: serviceAccount(), fetch: ff.fetch, sleep: noSleep });
    await expect(gcs.listObjects('fetchStats', BUCKET, PREFIX)).rejects.toMatchObject({ kind: 'auth', code: 'invalid_grant', op: 'fetchStats' });
    ff.assertDone();
  });
});

describe('GCS client: objects.list and alt=media', () => {
  const client = (fetch: ReturnType<typeof createFakeFetch>['fetch']) =>
    createGcsClient({ credentials: serviceAccount(), fetch, tokenProvider: async () => 'tok', sleep: noSleep });

  it('lists with prefix + fields and follows nextPageToken; keeps only names under the prefix', async () => {
    const ff = createFakeFetch([
      {
        method: 'GET',
        path: LIST_PATH,
        query: (q) => q.get('prefix') === PREFIX && q.get('fields') === GCS_LIST_FIELDS && !q.has('pageToken'),
        reply: { json: { items: [{ name: `${PREFIX}_country.csv`, generation: '17', size: '10' }], nextPageToken: 'p2' } },
      },
      {
        method: 'GET',
        path: LIST_PATH,
        query: { pageToken: 'p2', prefix: PREFIX },
        reply: { json: { items: [{ name: OBJECT, generation: 18 }, { name: 'stats/other.csv', generation: '1' }] } },
      },
    ]);
    const objects = await client(ff.fetch).listObjects('fetchStats', BUCKET, PREFIX);
    ff.assertDone();
    expect(objects).toEqual([
      { name: `${PREFIX}_country.csv`, generation: '17', size: 10 },
      { name: OBJECT, generation: '18', size: null },
    ]);
    expect(ff.calls[0]?.url.startsWith(`${GCS_BASE_URL}b/${BUCKET}/o?`)).toBe(true);
    expect(ff.calls[0]?.headers.authorization).toBe('Bearer tok');
  });

  it('downloads with the object name URL-encoded (slashes as %2F) and alt=media, with the bearer token', async () => {
    const ff = createFakeFetch([{ method: 'GET', path: /^\/storage\/v1\/b\/[^/]+\/o\/[^/]+$/, query: { alt: 'media' }, reply: { text: 'Date\n' } }]);
    const bytes = await client(ff.fetch).download('fetchStats', BUCKET, OBJECT);
    ff.assertDone();
    expect(new TextDecoder().decode(bytes)).toBe('Date\n');
    expect(ff.calls[0]?.url).toBe(`${GCS_BASE_URL}b/${BUCKET}/o/${encodeURIComponent(OBJECT)}?alt=media`);
    expect(ff.calls[0]?.url).toContain('stats%2Finstalls%2Finstalls_com.acme.tickets_202609_overview.csv');
    expect(ff.calls[0]?.headers.authorization).toBe('Bearer tok');
  });

  it('403 on the list → permission (bucket forbidden), 404 → not_found (bucket missing)', async () => {
    const ff = createFakeFetch([
      { method: 'GET', path: LIST_PATH, reply: { status: 403, json: statsFixtureJson('google', 'synth-gcs-error-403.json') } },
      { method: 'GET', path: LIST_PATH, reply: { status: 404, json: statsFixtureJson('google', 'synth-gcs-error-404.json') } },
    ]);
    const gcs = client(ff.fetch);
    const forbidden = await gcs.listObjects('fetchStats', BUCKET, PREFIX).catch((e: unknown) => e);
    expect(isStoreError(forbidden) && forbidden.toJSON()).toMatchObject({ kind: 'permission', code: 'forbidden', httpStatus: 403, op: 'fetchStats' });
    const missing = await gcs.listObjects('fetchStats', BUCKET, PREFIX).catch((e: unknown) => e);
    expect(isStoreError(missing) && missing.toJSON()).toMatchObject({ kind: 'not_found', code: 'notFound', httpStatus: 404 });
    ff.assertDone(); // neither retried
  });

  it('a 404 on the download → not_found with GCS_OBJECT_NOT_FOUND (never read as a missing bucket)', async () => {
    const ff = createFakeFetch([{ method: 'GET', path: /\/o\/.+/, reply: { status: 404, json: { error: { code: 404, message: 'No such object' } } } }]);
    await expect(client(ff.fetch).download('fetchStats', BUCKET, OBJECT)).rejects.toMatchObject({ kind: 'not_found', code: GCS_OBJECT_NOT_FOUND });
  });

  it('a 503 on the list is retried; an object above the size cap fails without reading it', async () => {
    const ff = createFakeFetch([
      { method: 'GET', path: LIST_PATH, reply: { status: 503, json: { error: { code: 503, message: 'Backend Error' } } } },
      { method: 'GET', path: LIST_PATH, reply: { json: {} } },
      { method: 'GET', path: /\/o\/.+/, reply: { text: 'x', headers: { 'content-length': String(GCS_OBJECT_MAX_BYTES + 1) } } },
    ]);
    const gcs = client(ff.fetch);
    await expect(gcs.listObjects('fetchStats', BUCKET, PREFIX)).resolves.toEqual([]);
    await expect(gcs.download('fetchStats', BUCKET, OBJECT)).rejects.toMatchObject({ code: 'DOWNLOAD_TOO_LARGE' });
    ff.assertDone();
  });

  it('an unexpected list body → unknown', async () => {
    const ff = createFakeFetch([{ method: 'GET', path: LIST_PATH, reply: { json: { items: [{ generation: '1' }] } } }]);
    await expect(client(ff.fetch).listObjects('fetchStats', BUCKET, PREFIX)).rejects.toMatchObject({ kind: 'unknown' });
  });
});
