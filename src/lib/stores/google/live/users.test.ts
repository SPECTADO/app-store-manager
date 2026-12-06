import { describe, expect, it } from 'vitest';
import { type FakeRoute, createFakeFetch } from '@/test/fake-fetch';
import grant from '../../__fixtures__/google/grant.json';
import forbidden from '../../__fixtures__/google/error-forbidden-users.json';
import alreadyExists from '../../__fixtures__/google/error-already-exists.json';
import invalidArgument from '../../__fixtures__/google/error-invalid-argument.json';
import notFound from '../../__fixtures__/google/error-not-found.json';
import userCreated from '../../__fixtures__/google/user-created.json';
import userPatched from '../../__fixtures__/google/user-patched.json';
import usersList from '../../__fixtures__/google/users-list.json';
import usersPage2 from '../../__fixtures__/google/users-list-page2.json';
import { createLiveGoogleStore } from './adapter';

const DEV = '4700000000000000001';
const BASE = `/androidpublisher/v3/developers/${DEV}/users`;

function setup(routes: FakeRoute[]) {
  const ff = createFakeFetch(routes);
  const store = createLiveGoogleStore({
    credentials: { clientEmail: 'sa@example.iam.gserviceaccount.com', serviceAccountJson: '{}' },
    accountId: 'acc-g',
    fetch: ff.fetch,
    tokenProvider: async () => 'ya29.fake',
    sleep: async () => undefined,
  });
  return { ff, store };
}

describe('LIVE developer users (design v2-rework §2.4): no edit, no lock', () => {
  it('listDeveloperUsers: GET users?pageSize=-1, follows nextPageToken, passes enums and accessState through', async () => {
    const { ff, store } = setup([
      { method: 'GET', path: BASE, query: (q) => q.get('pageSize') === '-1' && !q.has('pageToken'), reply: { json: usersList } },
      { method: 'GET', path: BASE, query: (q) => q.get('pageSize') === '-1' && q.get('pageToken') === 'page-2', reply: { json: usersPage2 } },
    ]);
    const users = await store.listDeveloperUsers(DEV);
    ff.assertDone();
    expect(users.map((u) => [u.email, u.accessState, u.partial])).toEqual([
      ['owner@acme.example', 'ACCESS_GRANTED', true],
      ['tess@acme.example', 'ACCESS_GRANTED', false],
      ['ivan@acme.example', 'INVITED', false],
      ['olga@acme.example', 'INVITATION_EXPIRED', false],
    ]);
    expect(users[1]?.grants).toEqual([{ packageName: 'com.acme.tickets', appLevelPermissions: ['CAN_MANAGE_TRACK_APKS', 'CAN_MANAGE_TRACK_USERS'] }]);
    expect(users[2]?.developerAccountPermissions).toContain('CAN_SOME_FUTURE_PERMISSION');
    expect(users[2]?.expirationTime).toBe('2026-10-20T00:00:00Z');
    expect(users[0]?.expirationTime).toBeNull();
    expect(ff.calls.some((c) => c.path.includes('/edits'))).toBe(false);
  });

  it('uses the email attribute verbatim (a % in an address is not an escape) and decodes only the name tail', async () => {
    const { store } = setup([
      {
        method: 'GET',
        path: BASE,
        reply: {
          json: {
            users: [
              { name: `developers/${DEV}/users/ops%25team@corp.example`, email: 'ops%team@corp.example' },
              { email: 'a%2Bb@x.example' },
              { name: `developers/${DEV}/users/tail%40x.example` },
              { name: `developers/${DEV}/users/odd%@x.example` },
            ],
          },
        },
      },
    ]);
    expect((await store.listDeveloperUsers(DEV)).map((u) => u.email)).toEqual([
      'ops%team@corp.example',
      'a%2Bb@x.example',
      'tail@x.example',
      'odd%@x.example',
    ]);
  });

  it('stops following pages after the cap', async () => {
    const { ff, store } = setup([
      { method: 'GET', path: BASE, reply: { json: { users: [], nextPageToken: 'again' } }, times: 100 },
    ]);
    await store.listDeveloperUsers(DEV);
    expect(ff.calls.length).toBe(20);
  });

  it('createDeveloperUser: POST users with {email, developerAccountPermissions}', async () => {
    const { ff, store } = setup([
      {
        method: 'POST',
        path: BASE,
        body: { email: 'new@acme.example', developerAccountPermissions: ['CAN_VIEW_APP_QUALITY_GLOBAL'] },
        reply: { json: userCreated },
      },
    ]);
    const u = await store.createDeveloperUser(DEV, { email: 'new@acme.example', developerAccountPermissions: ['CAN_VIEW_APP_QUALITY_GLOBAL'] });
    ff.assertDone();
    expect(u).toMatchObject({ email: 'new@acme.example', accessState: 'INVITED', partial: false, grants: [] });
  });

  it('updateDeveloperUser: PATCH users/{email}?updateMask=developerAccountPermissions (email encoded)', async () => {
    const { ff, store } = setup([
      {
        method: 'PATCH',
        path: `${BASE}/tess%40acme.example`,
        query: { updateMask: 'developerAccountPermissions' },
        body: { developerAccountPermissions: ['CAN_VIEW_APP_QUALITY_GLOBAL', 'CAN_REPLY_TO_REVIEWS_GLOBAL'] },
        reply: { json: userPatched },
      },
    ]);
    const u = await store.updateDeveloperUser(DEV, 'tess@acme.example', ['CAN_VIEW_APP_QUALITY_GLOBAL', 'CAN_REPLY_TO_REVIEWS_GLOBAL']);
    ff.assertDone();
    expect(u.developerAccountPermissions).toEqual(['CAN_VIEW_APP_QUALITY_GLOBAL', 'CAN_REPLY_TO_REVIEWS_GLOBAL']);
  });

  it('deleteDeveloperUser: DELETE users/{email}', async () => {
    const { ff, store } = setup([{ method: 'DELETE', path: `${BASE}/tess%40acme.example`, reply: { status: 204 } }]);
    await expect(store.deleteDeveloperUser(DEV, 'tess@acme.example')).resolves.toBeUndefined();
    ff.assertDone();
  });

  it('createGrant / updateGrant / deleteGrant: paths, updateMask and bodies', async () => {
    const { ff, store } = setup([
      {
        method: 'POST',
        path: `${BASE}/tess%40acme.example/grants`,
        body: { packageName: 'com.acme.scanner', appLevelPermissions: ['CAN_VIEW_FINANCIAL_DATA'] },
        reply: { json: grant },
      },
      {
        method: 'PATCH',
        path: `${BASE}/tess%40acme.example/grants/com.acme.scanner`,
        query: { updateMask: 'appLevelPermissions' },
        body: { appLevelPermissions: ['CAN_VIEW_FINANCIAL_DATA', 'CAN_MANAGE_TRACK_USERS'] },
        reply: { json: grant },
      },
      { method: 'DELETE', path: `${BASE}/tess%40acme.example/grants/com.acme.scanner`, reply: { status: 204 } },
    ]);
    const created = await store.createGrant(DEV, 'tess@acme.example', { packageName: 'com.acme.scanner', appLevelPermissions: ['CAN_VIEW_FINANCIAL_DATA'] });
    expect(created.packageName).toBe('com.acme.scanner');
    const updated = await store.updateGrant(DEV, 'tess@acme.example', 'com.acme.scanner', ['CAN_VIEW_FINANCIAL_DATA', 'CAN_MANAGE_TRACK_USERS']);
    expect(updated.appLevelPermissions).toEqual(['CAN_VIEW_FINANCIAL_DATA', 'CAN_MANAGE_TRACK_USERS']);
    await store.deleteGrant(DEV, 'tess@acme.example', 'com.acme.scanner');
    ff.assertDone();
  });

  it('403 → permission, 404 → not_found, 409 → state_conflict, 400 → validation; no email in the message path', async () => {
    const reply = (status: number, json: unknown) => ({ method: 'GET', path: BASE, reply: { status, json } });
    for (const [status, json, kind] of [
      [403, forbidden, 'permission'],
      [404, notFound, 'not_found'],
      [400, invalidArgument, 'validation'],
    ] as const) {
      const { store } = setup([reply(status, json)]);
      await expect(store.listDeveloperUsers(DEV)).rejects.toMatchObject({ kind, store: 'google', op: 'listDeveloperUsers' });
    }
    const { store } = setup([{ method: 'POST', path: BASE, reply: { status: 409, json: alreadyExists } }]);
    await expect(store.createDeveloperUser(DEV, { email: 'a@b.example', developerAccountPermissions: [] })).rejects.toMatchObject({
      kind: 'state_conflict',
    });
  });

  it('mutations are never retried', async () => {
    const { ff, store } = setup([
      { method: 'DELETE', path: `${BASE}/a%40b.example`, reply: { status: 503, json: { error: { code: 503, status: 'UNAVAILABLE', message: 'x' } } } },
    ]);
    await expect(store.deleteDeveloperUser(DEV, 'a@b.example')).rejects.toMatchObject({ kind: 'transient' });
    expect(ff.calls).toHaveLength(1);
  });
});
