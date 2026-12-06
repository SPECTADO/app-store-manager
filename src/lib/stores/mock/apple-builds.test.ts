import { beforeEach, describe, expect, it } from 'vitest';
import type { AppleStore } from '@/lib/stores/apple/interface';
import { createFakeClock } from '@/test/fake-clock';
import { expectStoreError } from '../contract/apple.contract';
import { createMockAppleStore } from './apple';
import { FIXTURE_IDS, type MockWorld, seedFixture } from './fixture';
import { createMockWorld } from './world';

const APP = FIXTURE_IDS.apple;

describe('MOCK Apple builds methods (design v2-rework §2.5)', () => {
  let world: MockWorld;
  let store: AppleStore;

  beforeEach(() => {
    const clock = createFakeClock();
    world = createMockWorld(seedFixture(), { clock: clock.now });
    store = createMockAppleStore({ credentials: { keyId: 'MOCK000001' }, world });
  });

  describe('listBuilds / listBetaGroups', () => {
    it('every build in every state, newest first, with the version it is attached to', async () => {
      const inv = await store.listBuilds(APP.tickets);
      expect(inv.truncated).toBe(false);
      const dates = inv.builds.map((b) => b.uploadedDate);
      expect(dates).toEqual([...dates].sort((a, b) => b.localeCompare(a)));
      expect(inv.builds[0]?.id).toBe('b-t-430');
      expect(inv.builds.map((b) => b.id)).toHaveLength(world.apple[APP.tickets]?.builds.length ?? -1);
      const byId = Object.fromEntries(inv.builds.map((b) => [b.id, b]));
      expect(byId['b-t-430']?.processingState).toBe('PROCESSING');
      expect(byId['b-t-360']?.expired).toBe(true);
      expect(byId['b-t-355']?.processingState).toBe('INVALID');
      expect(byId['b-t-400']?.storeVersion).toEqual({ id: 'asv-t-320', versionString: '3.2.0', state: 'READY_FOR_DISTRIBUTION' });
      expect(byId['b-t-420']?.storeVersion?.id).toBe('asv-t-331');
      expect(byId['b-t-430']?.storeVersion).toBeNull();
    });

    it('groupId keeps only the builds of that group; groups equal listBetaGroups', async () => {
      const inv = await store.listBuilds(APP.tickets, { groupId: 'bg-t-public' });
      expect(inv.builds.map((b) => b.id)).toEqual(['b-t-415']);
      expect(inv.groups.map((g) => g.id)).toEqual((await store.listBetaGroups(APP.tickets)).map((g) => g.id));
      expect((await store.listBetaGroups(APP.tickets)).find((g) => g.id === 'bg-t-public')).toMatchObject({
        publicLinkEnabled: true,
        publicLinkLimitEnabled: true,
        publicLinkLimit: 500,
      });
    });

    it('returns copies, not the world', async () => {
      const inv = await store.listBuilds(APP.tickets);
      inv.builds[0]!.expired = true;
      inv.groups[0]!.name = 'changed';
      expect((await store.listBuilds(APP.tickets)).builds[0]?.expired).toBe(false);
    });

    it('unknown app → not_found', async () => {
      await expectStoreError(store.listBuilds('0000000000'), ['not_found']);
      await expectStoreError(store.listBetaGroups('0000000000'), ['not_found']);
    });
  });

  describe('expireBuild', () => {
    it('expires: flags, dates, states, groups cleared; a second call → state_conflict', async () => {
      await store.expireBuild('b-t-415');
      const b = (await store.listBuilds(APP.tickets)).builds.find((x) => x.id === 'b-t-415');
      expect(b).toMatchObject({
        expired: true,
        internalState: 'EXPIRED',
        externalState: 'EXPIRED',
        groupIds: [],
        expirationDate: new Date(world.clock()).toISOString(),
      });
      await expectStoreError(store.expireBuild('b-t-415'), ['state_conflict']);
    });

    it('an expired build leaves the sync read; unknown id → not_found', async () => {
      await store.expireBuild('b-t-418');
      expect((await store.readAppState(APP.tickets)).builds.map((b) => b.id)).not.toContain('b-t-418');
      await expectStoreError(store.expireBuild('nope'), ['not_found']);
    });

    it('a build of another app is found by id', async () => {
      await expect(store.expireBuild('b-s-191')).resolves.toBeUndefined();
    });
  });

  describe('updateGroupPublicLink', () => {
    it('an internal group → state_conflict; unknown group → not_found', async () => {
      await expectStoreError(store.updateGroupPublicLink('bg-t-qa', { enabled: true }), ['state_conflict']);
      await expectStoreError(store.updateGroupPublicLink('nope', { enabled: true }), ['not_found']);
    });

    it('limit outside 1..10000 (or fractional) → validation, nothing changes', async () => {
      for (const limit of [0, 10_001, -3, 1.5]) {
        await expectStoreError(store.updateGroupPublicLink('bg-t-public', { limit }), ['validation']);
      }
      const g = (await store.listBetaGroups(APP.tickets)).find((x) => x.id === 'bg-t-public');
      expect(g?.publicLinkLimit).toBe(500);
      await expect(store.updateGroupPublicLink('bg-t-public', { limit: 10_000 })).resolves.toMatchObject({ publicLinkLimit: 10_000 });
      await expect(store.updateGroupPublicLink('bg-t-public', { limit: 1 })).resolves.toMatchObject({ publicLinkLimit: 1 });
    });

    it('enabling creates the link id and URL; disabling clears the URL and keeps the limit fields', async () => {
      const on = await store.updateGroupPublicLink('bg-s-ext', { enabled: true, limitEnabled: true, limit: 50 });
      expect(on.publicLinkEnabled).toBe(true);
      expect(on.publicLinkId).toEqual(expect.any(String));
      expect(on.publicLink).toBe(`https://testflight.apple.com/join/${on.publicLinkId}`);
      expect(on).toMatchObject({ publicLinkLimitEnabled: true, publicLinkLimit: 50 });
      const off = await store.updateGroupPublicLink('bg-s-ext', { enabled: false });
      expect(off).toMatchObject({ publicLinkEnabled: false, publicLink: null, publicLinkLimitEnabled: true, publicLinkLimit: 50 });
      // the world reports the same as the call
      expect((await store.listBetaGroups(APP.scanner)).find((g) => g.id === 'bg-s-ext')).toEqual(off);
    });

    it('only the keys present change; limit null clears the number', async () => {
      const g = await store.updateGroupPublicLink('bg-t-public', { limitEnabled: false, limit: null });
      expect(g).toMatchObject({ publicLinkEnabled: true, publicLinkLimitEnabled: false, publicLinkLimit: null });
      expect(g.publicLink).toBe('https://testflight.apple.com/join/MOCKTIX1');
    });
  });
});
