import { generateKeyPairSync } from 'node:crypto';
import { decodeJwt, decodeProtectedHeader, importSPKI, jwtVerify } from 'jose';
import { describe, expect, it } from 'vitest';
import appsPage1 from '@/lib/stores/__fixtures__/apple/apps-page1.json';
import appsPage2 from '@/lib/stores/__fixtures__/apple/apps-page2.json';
import notAuthorized from '@/lib/stores/__fixtures__/apple/error-not-authorized.json';
import rateLimitBody from '@/lib/stores/__fixtures__/apple/error-rate-limit.json';
import type { AppleCredentials } from '@/lib/stores/apple/types';
import { StoreError } from '@/lib/stores/errors';
import { createFakeClock } from '@/test/fake-clock';
import { createFakeFetch } from '@/test/fake-fetch';
import {
  APPLE_API_BASE,
  JWT_AUDIENCE,
  createAppleClient,
  parseDocument,
  parseRateLimit,
  pathTemplate,
  qs,
  relId,
  relIds,
} from './client';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const P8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const SPKI = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const CREDS: AppleCredentials = { issuerId: '57246542-96fe-1a63-e053-0824d011072a', keyId: '2X9R4HXF34', p8: P8 };

const empty = { data: [] };

function setup(routes: Parameters<typeof createFakeFetch>[0] = [], o: { ordered?: boolean } = {}) {
  const clock = createFakeClock();
  const ff = createFakeFetch(routes, o);
  const sleeps: number[] = [];
  const client = createAppleClient({
    credentials: CREDS,
    fetch: ff.fetch,
    now: clock.now,
    random: () => 0,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { clock, ff, client, sleeps };
}

const bearer = (h: Record<string, string>) => (h.authorization ?? '').replace(/^Bearer /, '');

describe('Apple JWT', () => {
  it('ES256 with kid/typ, iss/aud/iat, exp = iat + 19 min (≤ 20 min), no scope, verifiable with the key', async () => {
    const { client, clock } = setup();
    const jwt = await client.token();
    expect(decodeProtectedHeader(jwt)).toEqual({ alg: 'ES256', kid: CREDS.keyId, typ: 'JWT' });
    const claims = decodeJwt(jwt);
    const iat = Math.floor(clock.now() / 1000);
    expect(claims).toEqual({ iss: CREDS.issuerId, aud: JWT_AUDIENCE, iat, exp: iat + 19 * 60 });
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBeLessThanOrEqual(20 * 60);
    const { payload } = await jwtVerify(jwt, await importSPKI(SPKI, 'ES256'), {
      issuer: CREDS.issuerId,
      audience: JWT_AUDIENCE,
      currentDate: clock.date(),
    });
    expect(payload.iss).toBe(CREDS.issuerId);
  });

  it('is cached and reused, then re-minted when less than 2 min remain', async () => {
    const { client, clock } = setup();
    const a = await client.token();
    clock.advance(16 * 60_000); // 3 min left
    expect(await client.token()).toBe(a);
    clock.advance(60_000 + 1000); // < 2 min left
    const b = await client.token();
    expect(b).not.toBe(a);
    expect(decodeJwt(b).iat).toBe(Math.floor(clock.now() / 1000));
  });

  it('parallel requests share one minted token', async () => {
    const { client, ff } = setup(
      [
        { method: 'GET', path: '/v1/apps', reply: { json: empty } },
        { method: 'GET', path: '/v1/users', reply: { json: empty } },
      ],
      { ordered: false },
    );
    await Promise.all([client.get('a', '/v1/apps'), client.get('b', '/v1/users')]);
    expect(new Set(ff.calls.map((c) => c.headers.authorization)).size).toBe(1);
  });

  it('an unreadable .p8 → StoreError auth', async () => {
    const client = createAppleClient({ credentials: { ...CREDS, p8: 'not a key' } });
    await expect(client.token()).rejects.toMatchObject({ kind: 'auth', store: 'apple' });
  });

  it('a 401 drops the cached token so the next call mints a fresh one', async () => {
    const { client, ff, clock } = setup([
      { method: 'GET', path: '/v1/apps', reply: { status: 401, json: notAuthorized } },
      { method: 'GET', path: '/v1/apps', reply: { json: empty } },
    ]);
    await expect(client.get('testConnection', '/v1/apps', 'limit=1')).rejects.toMatchObject({ kind: 'auth' });
    clock.advance(1000);
    await client.get('testConnection', '/v1/apps', 'limit=1');
    const [first, second] = ff.calls.map((c) => bearer(c.headers));
    expect(first).not.toBe(second);
    ff.assertDone();
  });
});

describe('X-Rate-Limit', () => {
  it('parses the documented header', () => {
    expect(parseRateLimit('user-hour-lim:3500;user-hour-rem:500;')).toEqual({ limit: 3500, remaining: 500 });
    expect(parseRateLimit('user-hour-rem:12; user-hour-lim:3600')).toEqual({ limit: 3600, remaining: 12 });
    expect(parseRateLimit(null)).toBeNull();
    expect(parseRateLimit('user-hour-lim:3500;')).toBeNull();
    expect(parseRateLimit('garbage')).toBeNull();
  });

  it('is read from every response, including errors', async () => {
    const { client } = setup([
      { method: 'GET', path: '/v1/apps', reply: { json: empty, headers: { 'X-Rate-Limit': 'user-hour-lim:3500;user-hour-rem:3400;' } } },
      {
        method: 'GET',
        path: '/v1/apps',
        reply: { status: 404, json: { errors: [{ status: '404', code: 'NOT_FOUND', title: 't', detail: 'd' }] }, headers: { 'x-rate-limit': 'user-hour-lim:3500;user-hour-rem:3399;' } },
      },
    ]);
    expect(client.rateLimit()).toBeNull();
    await client.get('a', '/v1/apps');
    expect(client.rateLimit()).toEqual({ limit: 3500, remaining: 3400 });
    await expect(client.get('a', '/v1/apps')).rejects.toBeInstanceOf(StoreError);
    expect(client.rateLimit()).toEqual({ limit: 3500, remaining: 3399 });
  });
});

describe('requests', () => {
  it('sends the bearer token, the literal query (brackets and commas unescaped) and JSON bodies', async () => {
    const { client, ff } = setup([
      { method: 'GET', path: '/v1/apps', reply: { json: appsPage2 } },
      { method: 'PATCH', path: '/v1/builds/b-1', body: { data: { type: 'builds', id: 'b-1' } }, reply: { status: 204 } },
    ]);
    const doc = await client.get('listApps', '/v1/apps', 'limit=200&fields[apps]=name,bundleId,sku,primaryLocale');
    expect(ff.calls[0]?.url).toBe(`${APPLE_API_BASE}/v1/apps?limit=200&fields[apps]=name,bundleId,sku,primaryLocale`);
    expect(ff.calls[0]?.headers.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(doc.data.map((r) => r.id)).toEqual(['1000000003']);
    expect(await client.send('declareEncryption', 'PATCH', '/v1/builds/b-1', { data: { type: 'builds', id: 'b-1' } })).toBeNull();
    expect(ff.calls[1]?.headers['content-type']).toBe('application/json');
    ff.assertDone();
  });

  it('getAll follows links.next verbatim', async () => {
    const { client, ff } = setup([
      { method: 'GET', path: '/v1/apps', query: { limit: '200' }, reply: { json: appsPage1 } },
      { method: 'GET', path: '/v1/apps', query: { cursor: 'Mg.AAA' }, reply: { json: appsPage2 } },
    ]);
    const doc = await client.getAll('listApps', '/v1/apps', 'limit=200&fields[apps]=name,bundleId,sku,primaryLocale');
    expect(doc.data.map((r) => r.id)).toEqual(['1000000001', '1000000002', '1000000003']);
    expect(ff.calls[1]?.url).toBe(appsPage1.links.next);
    ff.assertDone();
  });

  it('never sends the token to a links.next on another host', async () => {
    const { client } = setup([
      { method: 'GET', path: '/v1/apps', reply: { json: { data: [], links: { next: 'https://evil.example/v1/apps?cursor=x' } } } },
    ]);
    await expect(client.getAll('listApps', '/v1/apps', 'limit=200')).rejects.toMatchObject({ kind: 'unknown' });
  });

  it('GETs retry a 429 by default; with retryRateLimit=false a 429 surfaces at once but 5xx still retries', async () => {
    const r429 = { method: 'GET', path: '/v1/apps', reply: { status: 429, json: rateLimitBody } };
    const ok = { method: 'GET', path: '/v1/apps', reply: { json: empty } };
    const a = setup([r429, ok]);
    await a.client.get('x', '/v1/apps');
    expect(a.sleeps).toEqual([1000]);

    const b = setup([r429]);
    await expect(b.client.get('readAppState', '/v1/apps', undefined, { retryRateLimit: false })).rejects.toMatchObject({
      kind: 'rate_limited',
    });
    expect(b.sleeps).toEqual([]);
    b.ff.assertDone();

    const c = setup([{ method: 'GET', path: '/v1/apps', reply: { status: 503, text: 'busy' } }, ok]);
    await c.client.get('readAppState', '/v1/apps', undefined, { retryRateLimit: false });
    expect(c.sleeps).toEqual([1000]);
    c.ff.assertDone();
  });

  it('mutations are never retried', async () => {
    const { client, ff } = setup([{ method: 'POST', path: '/v1/appStoreVersionReleaseRequests', reply: { status: 503, text: '' } }]);
    await expect(client.send('releaseVersion', 'POST', '/v1/appStoreVersionReleaseRequests', { data: {} })).rejects.toMatchObject({
      kind: 'transient',
    });
    expect(ff.calls).toHaveLength(1);
  });

  it('a 2xx body that is not JSON:API → unknown', async () => {
    const { client } = setup([{ method: 'GET', path: '/v1/apps', reply: { json: { data: 'nope' } } }]);
    await expect(client.get('listApps', '/v1/apps')).rejects.toMatchObject({ kind: 'unknown', op: 'listApps' });
  });
});

describe('helpers', () => {
  it('qs encodes only the interpolated values', () => {
    expect(qs`filter[email]=${'a+b@x.io'}&filter[apps]=${'123'}&limit=1`).toBe('filter[email]=a%2Bb%40x.io&filter[apps]=123&limit=1');
  });

  it('pathTemplate hides ids', () => {
    expect(pathTemplate('/v1/apps/123/appStoreVersions')).toBe('/v1/apps/{id}/appStoreVersions');
    expect(pathTemplate('/v1/betaGroups/bg-1/relationships/betaTesters')).toBe('/v1/betaGroups/{id}/relationships/betaTesters');
  });

  it('parseDocument normalizes single resources and linkage helpers read relationships', () => {
    const doc = parseDocument('x', {
      data: { type: 'apps', id: '1', relationships: { build: { data: { type: 'builds', id: 'b' } }, groups: { data: [{ type: 'g', id: 'g1' }] }, links: { links: {} } } },
    });
    const r = doc.data[0];
    expect(doc).toMatchObject({ included: [], next: null });
    expect(r && relId(r, 'build')).toBe('b');
    expect(r && relIds(r, 'groups')).toEqual(['g1']);
    expect(r && relId(r, 'links')).toBeNull();
    expect(r && relIds(r, 'nothing')).toEqual([]);
  });
});
