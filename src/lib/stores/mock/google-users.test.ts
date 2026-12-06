import { beforeEach, describe, expect, it } from 'vitest';
import type { GoogleStore } from '@/lib/stores/google/interface';
import { expectStoreError } from '@/lib/stores/contract/apple.contract';
import { FIXTURE_IDS, type MockWorld, seedFixture } from './fixture';
import { MOCK_GOOGLE_CLIENT_EMAIL } from './credentials';
import { createMockGoogleStore } from './google';
import { createMockWorld, setMockUserManagement } from './world';
import { createFakeClock } from '@/test/fake-clock';

const DEV = FIXTURE_IDS.googleDeveloperId;
const TICKETS = FIXTURE_IDS.google.tickets;

describe('Google MOCK developer users (design v2-rework §2.5)', () => {
  let world: MockWorld;
  let store: GoogleStore;
  beforeEach(() => {
    world = createMockWorld(seedFixture(), { clock: createFakeClock().now });
    store = createMockGoogleStore({ credentials: { clientEmail: MOCK_GOOGLE_CLIENT_EMAIL }, accountId: 'acc-g', world });
  });
  const find = async (email: string) => (await store.listDeveloperUsers(DEV)).find((u) => u.email === email);

  it('lists the seeded users, the owner as partial', async () => {
    const users = await store.listDeveloperUsers(DEV);
    expect(users.find((u) => u.email === 'owner@acme.example')?.partial).toBe(true);
    expect(users.find((u) => u.email === MOCK_GOOGLE_CLIENT_EMAIL)?.developerAccountPermissions).toContain('CAN_MANAGE_PERMISSIONS_GLOBAL');
    expect(users.map((u) => u.accessState)).toEqual(expect.arrayContaining(['INVITED', 'INVITATION_EXPIRED', 'ACCESS_GRANTED']));
  });

  it('another developer id → not_found; without user management → permission (all seven methods)', async () => {
    await expectStoreError(store.listDeveloperUsers('999'), ['not_found']);
    await expectStoreError(store.deleteGrant('999', 'a@b.example', TICKETS), ['not_found']);
    setMockUserManagement(world, 'google', false);
    const calls = [
      store.listDeveloperUsers(DEV),
      store.createDeveloperUser(DEV, { email: 'x@acme.example', developerAccountPermissions: [] }),
      store.updateDeveloperUser(DEV, 'tess@acme.example', []),
      store.deleteDeveloperUser(DEV, 'tess@acme.example'),
      store.createGrant(DEV, 'tess@acme.example', { packageName: 'p', appLevelPermissions: [] }),
      store.updateGrant(DEV, 'tess@acme.example', TICKETS, []),
      store.deleteGrant(DEV, 'tess@acme.example', TICKETS),
    ];
    for (const c of calls) await expectStoreError(c, ['permission']);
    expect(world.playDeveloper.users.some((u) => u.email === 'x@acme.example')).toBe(false);
  });

  it('create: INVITED with an expiry, visible in the next list; an existing email → state_conflict', async () => {
    const created = await store.createDeveloperUser(DEV, { email: 'new@acme.example', developerAccountPermissions: ['CAN_VIEW_APP_QUALITY_GLOBAL'] });
    expect(created).toMatchObject({ accessState: 'INVITED', partial: false, grants: [] });
    expect(created.expirationTime).not.toBeNull();
    expect(await find('new@acme.example')).toEqual(created);
    await expectStoreError(store.createDeveloperUser(DEV, { email: 'NEW@acme.example', developerAccountPermissions: [] }), ['state_conflict']);
    await expectStoreError(store.createDeveloperUser(DEV, { email: 'not-an-email', developerAccountPermissions: [] }), ['validation']);
  });

  it('update and delete change the user; a partial user and an unknown user are refused', async () => {
    const up = await store.updateDeveloperUser(DEV, 'tess@acme.example', ['CAN_REPLY_TO_REVIEWS_GLOBAL']);
    expect(up.developerAccountPermissions).toEqual(['CAN_REPLY_TO_REVIEWS_GLOBAL']);
    expect((await find('tess@acme.example'))?.developerAccountPermissions).toEqual(['CAN_REPLY_TO_REVIEWS_GLOBAL']);
    await expectStoreError(store.updateDeveloperUser(DEV, 'owner@acme.example', []), ['permission']);
    await expectStoreError(store.deleteDeveloperUser(DEV, 'owner@acme.example'), ['permission']);
    await expectStoreError(store.updateDeveloperUser(DEV, 'nobody@acme.example', []), ['not_found']);
    await store.deleteDeveloperUser(DEV, 'tess@acme.example');
    expect(await find('tess@acme.example')).toBeUndefined();
    await expectStoreError(store.deleteDeveloperUser(DEV, 'tess@acme.example'), ['not_found']);
  });

  it('grants: create (existing package → state_conflict), update and delete (missing → not_found)', async () => {
    const g = await store.createGrant(DEV, 'ivan@acme.example', { packageName: 'com.acme.scanner', appLevelPermissions: ['CAN_MANAGE_TRACK_USERS'] });
    expect(g).toEqual({ packageName: 'com.acme.scanner', appLevelPermissions: ['CAN_MANAGE_TRACK_USERS'] });
    expect((await find('ivan@acme.example'))?.grants).toEqual([g]);
    await expectStoreError(store.createGrant(DEV, 'ivan@acme.example', g), ['state_conflict']);
    const up = await store.updateGrant(DEV, 'ivan@acme.example', 'com.acme.scanner', ['CAN_VIEW_FINANCIAL_DATA']);
    expect(up.appLevelPermissions).toEqual(['CAN_VIEW_FINANCIAL_DATA']);
    await store.deleteGrant(DEV, 'ivan@acme.example', 'com.acme.scanner');
    expect((await find('ivan@acme.example'))?.grants).toEqual([]);
    await expectStoreError(store.updateGrant(DEV, 'ivan@acme.example', 'com.acme.scanner', []), ['not_found']);
    await expectStoreError(store.deleteGrant(DEV, 'ivan@acme.example', 'com.acme.scanner'), ['not_found']);
    await expectStoreError(store.createGrant(DEV, 'nobody@acme.example', g), ['not_found']);
  });

  it('returns copies: mutating a result does not change the world; calls are logged without an edit', async () => {
    const users = await store.listDeveloperUsers(DEV);
    users[0]?.developerAccountPermissions.push('X');
    expect((await store.listDeveloperUsers(DEV))[0]?.developerAccountPermissions).not.toContain('X');
    expect(world.calls.filter((c) => c.op === 'listDeveloperUsers')).toHaveLength(2);
    expect(Object.values(world.google).every((a) => a.openEdit === null)).toBe(true);
  });
});
