import { generateKeyPairSync } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { describe, expect, it } from 'vitest';
import errorForbidden from '@/lib/stores/__fixtures__/apple/error-forbidden-users.json';
import invitationCreated from '@/lib/stores/__fixtures__/apple/user-invitation-created.json';
import invitations from '@/lib/stores/__fixtures__/apple/user-invitations.json';
import userPatched from '@/lib/stores/__fixtures__/apple/user-patched.json';
import visibleAppsPage from '@/lib/stores/__fixtures__/apple/user-visible-apps-page.json';
import usersVisibleApps from '@/lib/stores/__fixtures__/apple/users-visible-apps.json';
import { createFakeClock } from '@/test/fake-clock';
import { type FakeReply, type FakeRoute, createFakeFetch } from '@/test/fake-fetch';
import { createLiveAppleStore } from './adapter';

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const CREDS = { issuerId: 'issuer', keyId: 'KEY1234567', p8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };

const Q_USERS =
  'limit=200&include=visibleApps&limit[visibleApps]=50&fields[users]=username,firstName,lastName,roles,allAppsVisible,provisioningAllowed,visibleApps&fields[apps]=name';
const Q_INVITATIONS = 'limit=200&include=visibleApps&limit[visibleApps]=50&fields[apps]=name';

function call(method: string, target: string, reply: FakeReply, body?: unknown): FakeRoute {
  const [path = '', query = ''] = target.split('?');
  const expected = [...new URLSearchParams(query).entries()];
  return {
    method,
    path,
    query: (q) => isDeepStrictEqual([...q.entries()], expected),
    body: body === undefined ? (b: unknown) => b === undefined : body,
    reply,
  };
}
const ok = (json: unknown): FakeReply => ({ status: 200, json });

function mk(routes: FakeRoute[]) {
  const ff = createFakeFetch(routes, { ordered: false });
  const store = createLiveAppleStore({ credentials: CREDS, fetch: ff.fetch, now: createFakeClock().now, random: () => 0, sleep: async () => {} });
  return { ff, store };
}

/** the request body of the one recorded call with that method */
const bodyOf = (ff: ReturnType<typeof mk>['ff'], method: string) => ff.calls.find((c) => c.method === method)?.body;

describe('listTeamUsers', () => {
  it('parses roles, flags and the visible apps with their names; truncation comes from the relationship total', async () => {
    const { ff, store } = mk([call('GET', `/v1/users?${Q_USERS}`, ok(usersVisibleApps))]);
    const users = await store.listTeamUsers();
    ff.assertDone();
    expect(users[0]).toEqual({
      id: 'u-1',
      username: 'owner@acme.example',
      firstName: 'Olga',
      lastName: 'Owner',
      roles: ['ADMIN'],
      allAppsVisible: true,
      provisioningAllowed: true,
      visibleApps: [],
      visibleAppsTruncated: false,
    });
    expect(users[1]).toMatchObject({
      roles: ['DEVELOPER', 'APP_MANAGER'],
      visibleApps: [
        { id: '1000000001', name: 'Acme Tickets' },
        { id: '1000000002', name: 'Acme Scanner' },
      ],
      visibleAppsTruncated: false,
    });
    expect(users[2]).toMatchObject({ visibleApps: [{ id: '1000000001', name: 'Acme Tickets' }], visibleAppsTruncated: true });
  });

  it('follows every page', async () => {
    const page1 = { data: [usersVisibleApps.data[0]], links: { next: 'https://api.appstoreconnect.apple.com/v1/users?cursor=Mg.U&limit=200' } };
    const page2 = { data: [usersVisibleApps.data[1]], included: usersVisibleApps.included };
    const { ff, store } = mk([
      call('GET', `/v1/users?${Q_USERS}`, ok(page1)),
      call('GET', '/v1/users?cursor=Mg.U&limit=200', ok(page2)),
    ]);
    expect((await store.listTeamUsers()).map((u) => u.id)).toEqual(['u-1', 'u-2']);
    ff.assertDone();
  });

  it('a 403 (key without the Admin role) is permission', async () => {
    const { store } = mk([call('GET', `/v1/users?${Q_USERS}`, { status: 403, json: errorForbidden })]);
    await expect(store.listTeamUsers()).rejects.toMatchObject({ kind: 'permission', httpStatus: 403, op: 'listTeamUsers' });
  });
});

describe('listTeamInvitations', () => {
  it('parses email, expirationDate and included apps; both are optional', async () => {
    const { ff, store } = mk([call('GET', `/v1/userInvitations?${Q_INVITATIONS}`, ok(invitations))]);
    const list = await store.listTeamInvitations();
    ff.assertDone();
    expect(list[0]).toEqual({
      id: 'inv-1',
      email: 'new@acme.example',
      firstName: 'Nia',
      lastName: 'New',
      roles: ['DEVELOPER'],
      allAppsVisible: false,
      provisioningAllowed: false,
      expirationDate: '2026-12-20T10:00:00Z',
      visibleApps: [{ id: '1000000001', name: 'Acme Tickets' }],
      visibleAppsTruncated: false,
    });
    expect(list[1]).toMatchObject({ id: 'inv-2', expirationDate: null, visibleApps: [], allAppsVisible: true });
  });

  it('an answer without included apps leaves names null', async () => {
    const bare = { ...invitations, included: undefined };
    const { store } = mk([call('GET', `/v1/userInvitations?${Q_INVITATIONS}`, ok(bare))]);
    expect((await store.listTeamInvitations())[0]?.visibleApps).toEqual([{ id: '1000000001', name: null }]);
  });
});

describe('listUserVisibleApps', () => {
  it('reads all pages', async () => {
    const page2 = { data: [{ type: 'apps', id: '1000000003', attributes: { name: 'Acme Wallet' } }] };
    const { ff, store } = mk([
      call('GET', '/v1/users/u-3/visibleApps?limit=200&fields[apps]=name', ok(visibleAppsPage)),
      call('GET', '/v1/users/u-3/visibleApps?cursor=Mg.BBB&limit=200', ok(page2)),
    ]);
    expect(await store.listUserVisibleApps('u-3')).toEqual([
      { id: '1000000001', name: 'Acme Tickets' },
      { id: '1000000002', name: 'Acme Scanner' },
      { id: '1000000003', name: 'Acme Wallet' },
    ]);
    ff.assertDone();
  });
});

describe('inviteTeamUser', () => {
  const input = {
    email: 'fresh@acme.example',
    firstName: 'Finn',
    lastName: 'Fresh',
    roles: ['DEVELOPER' as const],
    allAppsVisible: false,
    provisioningAllowed: false,
    visibleAppIds: ['1000000001', '1000000002'],
  };
  const attributes = { email: 'fresh@acme.example', firstName: 'Finn', lastName: 'Fresh', roles: ['DEVELOPER'], allAppsVisible: false, provisioningAllowed: false };

  it('POSTs the attributes and the visible apps', async () => {
    const body = {
      data: {
        type: 'userInvitations',
        attributes,
        relationships: { visibleApps: { data: [{ type: 'apps', id: '1000000001' }, { type: 'apps', id: '1000000002' }] } },
      },
    };
    const { ff, store } = mk([call('POST', '/v1/userInvitations', { status: 201, json: invitationCreated }, body)]);
    expect(await store.inviteTeamUser(input)).toMatchObject({ id: 'inv-3', email: 'fresh@acme.example', expirationDate: '2026-12-21T10:00:00Z' });
    ff.assertDone();
  });

  it('sends no visibleApps relationship for all-apps access', async () => {
    const { ff, store } = mk([
      call('POST', '/v1/userInvitations', { status: 201, json: invitationCreated }, { data: { type: 'userInvitations', attributes: { ...attributes, allAppsVisible: true } } }),
    ]);
    await store.inviteTeamUser({ ...input, allAppsVisible: true });
    expect(() => ff.assertDone()).not.toThrow();
  });

  it('an ENTITY_* code on a 409 classifies as validation (error mapping order)', async () => {
    const { store } = mk([
      call('POST', '/v1/userInvitations', { status: 409, json: { errors: [{ status: '409', code: 'ENTITY_ERROR', detail: 'exists' }] } }, { data: { type: 'userInvitations', attributes: { ...attributes, allAppsVisible: true } } }),
    ]);
    await expect(store.inviteTeamUser({ ...input, allAppsVisible: true })).rejects.toMatchObject({ kind: 'validation', op: 'inviteTeamUser', httpStatus: 409 });
  });

  it('a plain 409 is state_conflict', async () => {
    const { store } = mk([
      call('POST', '/v1/userInvitations', { status: 409, json: { errors: [{ status: '409', code: 'CONFLICT', detail: 'exists' }] } }, { data: { type: 'userInvitations', attributes: { ...attributes, allAppsVisible: true } } }),
    ]);
    await expect(store.inviteTeamUser({ ...input, allAppsVisible: true })).rejects.toMatchObject({ kind: 'state_conflict' });
  });
});

describe('updateTeamUser', () => {
  const patch = { roles: ['APP_MANAGER' as const], allAppsVisible: false, provisioningAllowed: true };
  const attributes = { roles: ['APP_MANAGER'], allAppsVisible: false, provisioningAllowed: true };

  it('a role-only change carries no relationship', async () => {
    const { ff, store } = mk([call('PATCH', '/v1/users/u-2', ok(userPatched), { data: { type: 'users', id: 'u-2', attributes } })]);
    const user = await store.updateTeamUser('u-2', patch);
    ff.assertDone();
    expect(JSON.stringify(bodyOf(ff, 'PATCH'))).not.toContain('relationships');
    expect(user).toMatchObject({ id: 'u-2', roles: ['APP_MANAGER'], provisioningAllowed: true });
  });

  it('a given list replaces the visible apps completely', async () => {
    const body = { data: { type: 'users', id: 'u-2', attributes, relationships: { visibleApps: { data: [{ type: 'apps', id: '1000000002' }] } } } };
    const { ff, store } = mk([call('PATCH', '/v1/users/u-2', ok(userPatched), body)]);
    await store.updateTeamUser('u-2', { ...patch, visibleAppIds: ['1000000002'] });
    expect(() => ff.assertDone()).not.toThrow();
  });

  it('an empty list is sent as an empty replacement', async () => {
    const body = { data: { type: 'users', id: 'u-2', attributes, relationships: { visibleApps: { data: [] } } } };
    const { ff, store } = mk([call('PATCH', '/v1/users/u-2', ok(userPatched), body)]);
    await store.updateTeamUser('u-2', { ...patch, visibleAppIds: [] });
    expect(() => ff.assertDone()).not.toThrow();
  });

  it('allAppsVisible ignores a given list', async () => {
    const attrs = { ...attributes, allAppsVisible: true };
    const { ff, store } = mk([call('PATCH', '/v1/users/u-2', ok(userPatched), { data: { type: 'users', id: 'u-2', attributes: attrs } })]);
    await store.updateTeamUser('u-2', { ...patch, allAppsVisible: true, visibleAppIds: ['1000000001'] });
    expect(() => ff.assertDone()).not.toThrow();
  });

  it('a 403 is permission', async () => {
    const { store } = mk([call('PATCH', '/v1/users/u-2', { status: 403, json: errorForbidden }, { data: { type: 'users', id: 'u-2', attributes } })]);
    await expect(store.updateTeamUser('u-2', patch)).rejects.toMatchObject({ kind: 'permission' });
  });
});

describe('removeTeamUser and cancelTeamInvitation', () => {
  it('DELETE the user and the invitation', async () => {
    const { ff, store } = mk([call('DELETE', '/v1/users/u-2', { status: 204 }), call('DELETE', '/v1/userInvitations/inv-1', { status: 204 })]);
    await expect(store.removeTeamUser('u-2')).resolves.toBeUndefined();
    await expect(store.cancelTeamInvitation('inv-1')).resolves.toBeUndefined();
    ff.assertDone();
  });

  it('removeTeamUser is never retried on a transient error', async () => {
    const { ff, store } = mk([call('DELETE', '/v1/users/u-2', { status: 503, json: {} })]);
    await expect(store.removeTeamUser('u-2')).rejects.toMatchObject({ kind: 'transient' });
    expect(ff.calls).toHaveLength(1);
  });

  it('a 404 is not_found', async () => {
    const { store } = mk([call('DELETE', '/v1/userInvitations/gone', { status: 404, json: { errors: [{ status: '404', code: 'NOT_FOUND', detail: 'x' }] } })]);
    await expect(store.cancelTeamInvitation('gone')).rejects.toMatchObject({ kind: 'not_found' });
  });
});
