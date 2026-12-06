import { generateKeyPairSync } from 'node:crypto';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { describe, expect, it } from 'vitest';
import { isStoreError } from '@/lib/stores/errors';
import type { GoogleCredentials } from '@/lib/stores/google/types';
import { createFakeFetch } from '@/test/fake-fetch';
import invalidGrant from '../../__fixtures__/google/error-token-invalid-grant.json';
import { PLAY_BASE_URL, PLAY_SCOPE, createPlayClient, seg } from './client';

const TOKEN_PATH = '/token';
const API = '/androidpublisher/v3/';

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

const noSleep = async () => undefined;

describe('Play client: OAuth token (google-auth-library JWT through the injected fetch)', () => {
  it('signs a JWT-bearer assertion for the androidpublisher scope and sends the bearer token', async () => {
    const creds = serviceAccount();
    const ff = createFakeFetch([
      { method: 'POST', path: TOKEN_PATH, reply: { json: { access_token: 'ya29.test-token', expires_in: 3600, token_type: 'Bearer' } } },
      { method: 'GET', path: `${API}applications/com.acme.app/tracks/production/releases`, reply: { json: { releases: [] } } },
      { method: 'GET', path: `${API}applications/com.acme.app/tracks/beta/releases`, reply: { json: {} } },
    ]);
    const client = createPlayClient({ credentials: creds, fetch: ff.fetch, sleep: noSleep });
    await client.request('readAppState', {
      method: 'GET',
      path: 'applications/com.acme.app/tracks/production/releases',
      pathTemplate: 'applications/{pkg}/tracks/{track}/releases',
    });
    await client.request('readAppState', {
      method: 'GET',
      path: 'applications/com.acme.app/tracks/beta/releases',
      pathTemplate: 'applications/{pkg}/tracks/{track}/releases',
    });
    ff.assertDone(); // one token request: the JWT client caches the access token

    const tokenReq = ff.calls[0];
    expect(tokenReq?.url).toBe('https://oauth2.googleapis.com/token');
    const form = new URLSearchParams(String(tokenReq?.body));
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const assertion = form.get('assertion') ?? '';
    expect(decodeProtectedHeader(assertion)).toMatchObject({ alg: 'RS256' });
    expect(decodeJwt(assertion)).toMatchObject({
      iss: 'sm-test@example.iam.gserviceaccount.com',
      scope: PLAY_SCOPE,
      aud: 'https://oauth2.googleapis.com/token',
    });
    expect(ff.calls[1]?.headers.authorization).toBe('Bearer ya29.test-token');
    expect(ff.calls[1]?.url.startsWith(PLAY_BASE_URL)).toBe(true);
  });

  it('invalid_grant from the token endpoint → auth, reduced to the OAuth code', async () => {
    const ff = createFakeFetch([{ method: 'POST', path: TOKEN_PATH, reply: { status: 400, json: invalidGrant } }]);
    const client = createPlayClient({ credentials: serviceAccount(), fetch: ff.fetch, sleep: noSleep });
    const e = await client.accessToken('testConnection').catch((err: unknown) => err);
    expect(isStoreError(e) && e.kind).toBe('auth');
    expect(isStoreError(e) && e.toJSON()).toMatchObject({ code: 'invalid_grant', op: 'testConnection', httpStatus: 400 });
    expect(JSON.stringify(isStoreError(e) && e.toJSON())).not.toContain('assertion');
    ff.assertDone(); // never retried
  });

  it('an unparsable or incomplete service-account JSON → auth before any request', async () => {
    const ff = createFakeFetch([]);
    for (const serviceAccountJson of ['not json', JSON.stringify({ client_email: 'x@y' })]) {
      const client = createPlayClient({ credentials: { clientEmail: 'x@y', serviceAccountJson }, fetch: ff.fetch, sleep: noSleep });
      await expect(client.accessToken('testConnection')).rejects.toMatchObject({ kind: 'auth', code: 'invalid_key', op: 'testConnection' });
    }
    expect(ff.calls).toHaveLength(0);
  });
});

describe('Play client: requests', () => {
  const creds: GoogleCredentials = { clientEmail: 'x@y', serviceAccountJson: '{}' };

  it('retries a transient token failure like a GET, then succeeds', async () => {
    let n = 0;
    const sleeps: number[] = [];
    const client = createPlayClient({
      credentials: creds,
      tokenProvider: async () => {
        n += 1;
        if (n < 3) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        return 'tok';
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      random: () => 0,
    });
    await expect(client.accessToken('testConnection')).resolves.toBe('tok');
    expect(sleeps).toEqual([1000, 2000]);
  });

  it('gives up after 3 token attempts', async () => {
    const client = createPlayClient({
      credentials: creds,
      tokenProvider: async () => {
        throw Object.assign(new Error('down'), { status: 503, response: { status: 503, data: 'x' } });
      },
      sleep: noSleep,
    });
    await expect(client.accessToken('readAppState')).rejects.toMatchObject({ kind: 'transient', op: 'readAppState' });
  });

  it('an empty token → auth', async () => {
    const client = createPlayClient({ credentials: creds, tokenProvider: async () => null, sleep: noSleep });
    await expect(client.accessToken('testConnection')).rejects.toMatchObject({ kind: 'auth' });
  });

  it('encodes path params, sets the query, maps errors with the edit scope', async () => {
    const ff = createFakeFetch([
      {
        method: 'POST',
        path: `${API}applications/com.acme.app/edits/e%2F1:commit`,
        query: { changesInReviewBehavior: 'ERROR_IF_IN_REVIEW' },
        reply: { status: 409, json: { error: { code: 409, status: 'ABORTED', message: 'stale' } } },
      },
    ]);
    const client = createPlayClient({ credentials: creds, fetch: ff.fetch, tokenProvider: async () => 'tok', sleep: noSleep });
    await expect(
      client.request('promote', {
        method: 'POST',
        path: `applications/${seg('com.acme.app')}/edits/${seg('e/1')}:commit`,
        pathTemplate: 'applications/{pkg}/edits/{editId}:commit',
        query: { changesInReviewBehavior: 'ERROR_IF_IN_REVIEW' },
        editScoped: true,
      }),
    ).rejects.toMatchObject({ kind: 'edit_invalid', op: 'promote', httpStatus: 409 });
    ff.assertDone();
    expect(seg('wear:production')).toBe('wear%3Aproduction');
  });

  it('GETs retry 5xx; mutations never retry', async () => {
    const ff = createFakeFetch([
      { method: 'GET', path: `${API}applications/p/tracks/production/releases`, reply: { status: 503, json: {} } },
      { method: 'GET', path: `${API}applications/p/tracks/production/releases`, reply: { json: { releases: [] } } },
      { method: 'PUT', path: `${API}applications/p/edits/1/tracks/production`, reply: { status: 503, json: {} } },
    ]);
    const client = createPlayClient({ credentials: creds, fetch: ff.fetch, tokenProvider: async () => 'tok', sleep: noSleep });
    await expect(
      client.request('x', { method: 'GET', path: 'applications/p/tracks/production/releases', pathTemplate: 't' }),
    ).resolves.toEqual({ releases: [] });
    await expect(
      client.request('x', { method: 'PUT', path: 'applications/p/edits/1/tracks/production', pathTemplate: 't', body: {} }),
    ).rejects.toMatchObject({ kind: 'transient' });
    ff.assertDone();
  });

  it('PATCH carries its body and query, and is never retried', async () => {
    const ff = createFakeFetch([
      {
        method: 'PATCH',
        path: `${API}developers/1/users/a%40b.example`,
        query: { updateMask: 'developerAccountPermissions' },
        body: { developerAccountPermissions: ['X'] },
        reply: { status: 503, json: { error: { code: 503, status: 'UNAVAILABLE', message: 'later' } } },
      },
    ]);
    const client = createPlayClient({ credentials: creds, fetch: ff.fetch, tokenProvider: async () => 'tok', sleep: noSleep });
    await expect(
      client.request('updateDeveloperUser', {
        method: 'PATCH',
        path: `developers/1/users/${seg('a@b.example')}`,
        pathTemplate: 'developers/{developer}/users/{email}',
        query: { updateMask: 'developerAccountPermissions' },
        body: { developerAccountPermissions: ['X'] },
      }),
    ).rejects.toMatchObject({ kind: 'transient' });
    ff.assertDone();
    expect(ff.calls).toHaveLength(1);
  });
});
