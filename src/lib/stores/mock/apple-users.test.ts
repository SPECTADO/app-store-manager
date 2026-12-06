import { beforeEach, describe, expect, it } from 'vitest';
import type { AppleStore } from '@/lib/stores/apple/interface';
import type { AppleTeamInviteInput } from '@/lib/stores/apple/types';
import { createFakeClock } from '@/test/fake-clock';
import { expectStoreError } from '../contract/apple.contract';
import { createMockAppleStore } from './apple';
import { FIXTURE_IDS, type MockWorld, seedFixture } from './fixture';
import { createMockWorld, setMockUserManagement } from './world';

const APP = FIXTURE_IDS.apple;
const DAY = 86_400_000;

describe('MOCK Apple team-user methods (design v2-rework §2.5)', () => {
  let world: MockWorld;
  let store: AppleStore;
  let clock: ReturnType<typeof createFakeClock>;

  beforeEach(() => {
    clock = createFakeClock();
    world = createMockWorld(seedFixture(), { clock: clock.now });
    store = createMockAppleStore({ credentials: { keyId: 'MOCK000001' }, world });
  });

  const invite = (over: Partial<AppleTeamInviteInput> = {}): AppleTeamInviteInput => ({
    email: 'newbie@acme.example',
    firstName: 'New',
    lastName: 'Bie',
    roles: ['DEVELOPER'],
    allAppsVisible: false,
    provisioningAllowed: false,
    visibleAppIds: [APP.tickets],
    ...over,
  });
  const patchOf = (id: string) => {
    const u = world.appleTeam.users.find((x) => x.id === id);
    if (!u) throw new Error(`no user ${id}`);
    return { roles: [...u.roles] as never, allAppsVisible: u.allAppsVisible, provisioningAllowed: u.provisioningAllowed };
  };

  it('a key without the Admin role → permission (FORBIDDEN_ERROR) on all seven methods', async () => {
    setMockUserManagement(world, 'apple', false);
    const calls = [
      () => store.listTeamUsers(),
      () => store.listTeamInvitations(),
      () => store.listUserVisibleApps('ascu-bob'),
      () => store.inviteTeamUser(invite()),
      () => store.updateTeamUser('ascu-bob', patchOf('ascu-bob')),
      () => store.removeTeamUser('ascu-bob'),
      () => store.cancelTeamInvitation('ascinv-erin'),
    ];
    for (const call of calls) {
      const e = await expectStoreError(call(), ['permission']);
      expect(e.code).toBe('FORBIDDEN_ERROR');
      expect(e.httpStatus).toBe(403);
    }
    expect(world.appleTeam.users.some((u) => u.id === 'ascu-bob')).toBe(true);
  });

  it('lists the seeded users and the invitation; list results are copies', async () => {
    const users = await store.listTeamUsers();
    expect(users.map((u) => u.username)).toEqual(expect.arrayContaining(['owner@acme.example', 'bob@acme.example']));
    users[0]!.roles.push('X');
    expect((await store.listTeamUsers())[0]?.roles).not.toContain('X');
    expect((await store.listTeamInvitations()).map((i) => i.email)).toEqual(['erin@acme.example']);
  });

  describe('visible apps', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `app-${i}`, name: `App ${i}` }));

    it('the list truncates at 50 and flags it; listUserVisibleApps returns all of them', async () => {
      const bob = world.appleTeam.users.find((u) => u.id === 'ascu-bob');
      if (!bob) throw new Error('seed changed');
      bob.visibleApps = many(60);
      const listed = (await store.listTeamUsers()).find((u) => u.id === 'ascu-bob');
      expect(listed?.visibleApps).toHaveLength(50);
      expect(listed?.visibleAppsTruncated).toBe(true);
      expect(await store.listUserVisibleApps('ascu-bob')).toHaveLength(60);
      const small = (await store.listTeamUsers()).find((u) => u.id === 'ascu-carol');
      expect(small?.visibleAppsTruncated).toBe(false);
    });

    it('unknown user → not_found', async () => {
      await expectStoreError(store.listUserVisibleApps('nope'), ['not_found']);
    });

    it('a seeded user lists exactly their apps', async () => {
      expect((await store.listUserVisibleApps('ascu-carol')).map((a) => a.id)).toEqual([APP.tickets, APP.kiosk]);
    });
  });

  describe('inviteTeamUser', () => {
    it('creates an invitation expiring in 3 days; it is listed', async () => {
      const inv = await store.inviteTeamUser(invite());
      expect(inv).toMatchObject({ email: 'newbie@acme.example', roles: ['DEVELOPER'], allAppsVisible: false });
      expect(inv.visibleApps).toEqual([{ id: APP.tickets, name: 'Acme Tickets' }]);
      expect(Date.parse(inv.expirationDate ?? '')).toBe(clock.now() + 3 * DAY);
      expect((await store.listTeamInvitations()).some((i) => i.id === inv.id)).toBe(true);
    });

    it('an email that is already a user or already invited (any case) → state_conflict', async () => {
      await expectStoreError(store.inviteTeamUser(invite({ email: 'BOB@acme.example' })), ['state_conflict']);
      await expectStoreError(store.inviteTeamUser(invite({ email: 'Erin@acme.example' })), ['state_conflict']);
      await store.inviteTeamUser(invite());
      await expectStoreError(store.inviteTeamUser(invite()), ['state_conflict']);
    });

    it('a bad email, no role, a non-limitable role with limited apps, an unknown app → validation', async () => {
      await expectStoreError(store.inviteTeamUser(invite({ email: 'nope' })), ['validation']);
      await expectStoreError(store.inviteTeamUser(invite({ roles: [] })), ['validation']);
      await expectStoreError(store.inviteTeamUser(invite({ roles: ['ACCESS_TO_REPORTS'] })), ['validation']);
      await expectStoreError(store.inviteTeamUser(invite({ visibleAppIds: ['0'] })), ['validation']);
      await expect(store.inviteTeamUser(invite({ roles: ['ADMIN'], allAppsVisible: true, visibleAppIds: [] }))).resolves.toMatchObject({
        allAppsVisible: true,
        visibleApps: [],
      });
    });

    it('a user who accepted is not modelled: cancel removes the invitation, an unknown id → not_found', async () => {
      await store.cancelTeamInvitation('ascinv-erin');
      expect(await store.listTeamInvitations()).toEqual([]);
      await expectStoreError(store.cancelTeamInvitation('ascinv-erin'), ['not_found']);
    });
  });

  describe('updateTeamUser', () => {
    it('changes roles and flags; visibleAppIds undefined leaves the apps unchanged', async () => {
      const u = await store.updateTeamUser('ascu-dave', { ...patchOf('ascu-dave'), roles: ['DEVELOPER'], provisioningAllowed: true });
      expect(u).toMatchObject({ roles: ['DEVELOPER'], provisioningAllowed: true });
      expect(u.visibleApps.map((a) => a.id)).toEqual([APP.tickets, APP.wallet]);
    });

    it('a visibleAppIds array fully replaces the list; it is ignored when allAppsVisible', async () => {
      const u = await store.updateTeamUser('ascu-dave', { ...patchOf('ascu-dave'), visibleAppIds: [APP.scanner] });
      expect(u.visibleApps.map((a) => a.id)).toEqual([APP.scanner]);
      expect((await store.listUserVisibleApps('ascu-dave')).map((a) => a.id)).toEqual([APP.scanner]);
      const all = await store.updateTeamUser('ascu-dave', { ...patchOf('ascu-dave'), allAppsVisible: true, visibleAppIds: [APP.kiosk] });
      expect(all).toMatchObject({ allAppsVisible: true, visibleApps: [] });
    });

    it('allAppsVisible=false only with the five limitable roles', async () => {
      for (const role of ['APP_MANAGER', 'DEVELOPER', 'MARKETING', 'SALES', 'CUSTOMER_SUPPORT'] as const) {
        await expect(store.updateTeamUser('ascu-bob', { ...patchOf('ascu-bob'), roles: [role] })).resolves.toMatchObject({ roles: [role] });
      }
      for (const role of ['ADMIN', 'FINANCE', 'ACCESS_TO_REPORTS', 'CREATE_APPS'] as const) {
        await expectStoreError(store.updateTeamUser('ascu-bob', { ...patchOf('ascu-bob'), roles: [role] }), ['validation']);
      }
      await expectStoreError(store.updateTeamUser('ascu-bob', { ...patchOf('ascu-bob'), roles: ['DEVELOPER', 'ADMIN'] }), ['validation']);
      await expect(
        store.updateTeamUser('ascu-bob', { ...patchOf('ascu-bob'), roles: ['ADMIN'], allAppsVisible: true }),
      ).resolves.toMatchObject({ roles: ['ADMIN'] });
    });

    it('the ACCOUNT_HOLDER role in the old or the new roles → state_conflict; unknown id → not_found', async () => {
      await expectStoreError(store.updateTeamUser('ascu-owner', { ...patchOf('ascu-owner'), roles: ['ADMIN'] }), ['state_conflict']);
      await expectStoreError(store.updateTeamUser('ascu-alice', { ...patchOf('ascu-alice'), roles: ['ACCOUNT_HOLDER'] }), ['state_conflict']);
      await expectStoreError(store.updateTeamUser('nope', patchOf('ascu-alice')), ['not_found']);
    });

    it('the change is visible to findAscUser / internal-group addTester (apps drive the rule)', async () => {
      await store.addTester(APP.tickets, 'bg-t-qa', { email: 'bob@acme.example' });
      await store.updateTeamUser('ascu-bob', { ...patchOf('ascu-bob'), visibleAppIds: [APP.scanner] });
      await expectStoreError(store.addTester(APP.tickets, 'bg-t-qa', { email: 'bob@acme.example' }), ['state_conflict']);
      await expect(store.findAscUser('bob@acme.example')).resolves.toEqual({ id: 'ascu-bob', username: 'bob@acme.example' });
    });
  });

  describe('removeTeamUser', () => {
    it('removes a user; the account holder → state_conflict; unknown → not_found', async () => {
      await store.removeTeamUser('ascu-bob');
      expect((await store.listTeamUsers()).some((u) => u.id === 'ascu-bob')).toBe(false);
      expect(await store.findAscUser('bob@acme.example')).toBeNull();
      await expectStoreError(store.removeTeamUser('ascu-owner'), ['state_conflict']);
      await expectStoreError(store.removeTeamUser('ascu-bob'), ['not_found']);
    });
  });
});
