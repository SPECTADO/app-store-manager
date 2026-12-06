import { beforeEach, describe, expect, it } from 'vitest';
import { CHANGES_ALREADY_IN_REVIEW, IN_REVIEW_MESSAGE } from '@/lib/stores/errors';
import type { GoogleStore } from '@/lib/stores/google/interface';
import type { PlayReleaseSummary } from '@/lib/stores/google/types';
import { FIXTURE_IDS, MOCK_BAD_GOOGLE_EMAIL_PREFIX, type MockWorld, seedFixture } from '@/lib/stores/mock/fixture';
import { assertEdit, createMockGoogleStore, deleteEdit, insertEdit } from '@/lib/stores/mock/google';
import { advanceReview } from '@/lib/stores/mock/transitions';
import { createMockWorld, injectFault } from '@/lib/stores/mock/world';
import { type FakeClock, createFakeClock } from '@/test/fake-clock';
import { expectStoreError } from './apple.contract';
import { googleContract } from './google.contract';

const PKG = FIXTURE_IDS.google;
const DELAY = 1000;

googleContract('mock', async () => {
  const clock = createFakeClock();
  const world = createMockWorld(seedFixture(), { clock: clock.now, reviewDelayMs: DELAY });
  return {
    store: createMockGoogleStore({ credentials: { clientEmail: 'mock-sa@mock.iam.gserviceaccount.com' }, accountId: 'acc-g', world }),
    badStore: createMockGoogleStore({ credentials: { clientEmail: `${MOCK_BAD_GOOGLE_EMAIL_PREFIX}example.com` }, accountId: 'acc-g', world }),
    packageName: PKG.tickets,
    scratchTrack: 'alpha',
    versionCode: '336',
    mutations: true,
    developerId: FIXTURE_IDS.googleDeveloperId,
    inviteEmail: 'contract-invitee@acme.example',
    users: true,
    stats: { bucket: 'pubsite_prod_rev_01234567890123456789', now: clock.now },
  };
});

describe('Google mock rules and timed transitions (store-adapter.md §5)', () => {
  let clock: FakeClock;
  let world: MockWorld;
  let store: GoogleStore;
  const storeFor = (accountId: string) =>
    createMockGoogleStore({ credentials: { clientEmail: 'mock-sa@mock.iam.gserviceaccount.com' }, accountId, world });

  beforeEach(() => {
    clock = createFakeClock();
    world = createMockWorld(seedFixture(), { clock: clock.now, reviewDelayMs: DELAY });
    store = storeFor('acc-1');
  });

  const lifecycle = async (pkg: string, track: string, vc: string) => {
    const list = (await store.readAppState(pkg)).summaries[track];
    return Array.isArray(list) ? list.find((s: PlayReleaseSummary) => s.versionCodes.includes(vc))?.lifecycle : undefined;
  };
  const productionOf = async (pkg: string) =>
    (await store.readAppState(pkg)).tracks.find((t) => t.track === 'production')?.releases ?? [];

  describe('edits', () => {
    it('inserting a second edit invalidates the first; deleting a stale edit is ignored', () => {
      const first = insertEdit(world, PKG.tickets, 'acc-1');
      const second = insertEdit(world, PKG.tickets, 'acc-2');
      expect(() => assertEdit(world, PKG.tickets, first)).toThrow(expect.objectContaining({ kind: 'edit_invalid', code: 'editNotFound' }));
      expect(() => assertEdit(world, PKG.tickets, second)).not.toThrow();
      deleteEdit(world, PKG.tickets, first);
      expect(world.google[PKG.tickets]?.openEdit).toEqual({ id: second, accountId: 'acc-2' });
      deleteEdit(world, PKG.tickets, second);
      expect(world.google[PKG.tickets]?.openEdit).toBeNull();
    });

    it('two accounts editing one package concurrently: the second edit invalidates the first (lock violation visible)', async () => {
      const a = storeFor('acc-1');
      const b = storeFor('acc-2'); // a different lock key: nothing serializes the two edits
      const results = await Promise.allSettled([a.readAppState(PKG.tickets), b.readAppState(PKG.tickets)]);
      expect(results.some((r) => r.status === 'rejected' && (r.reason as { kind?: string }).kind === 'edit_invalid')).toBe(true);
    });

    it('the same account serializes on the edit lock: no edit is invalidated', async () => {
      const a = storeFor('acc-1');
      const b = storeFor('acc-1');
      const results = await Promise.allSettled([
        a.readAppState(PKG.tickets),
        b.promote(PKG.tickets, { track: 'alpha', versionCode: '336', status: 'completed', expectSuperseded: ['334'] }),
        a.getReleaseContext(PKG.tickets),
      ]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
      expect(world.google[PKG.tickets]?.openEdit).toBeNull();
    });

    it('promote re-runs once on edit_invalid and succeeds', async () => {
      injectFault(world, { op: 'promote.tracks.update', kind: 'edit_invalid', code: 'editNotFound' });
      const r = await store.promote(PKG.tickets, { track: 'alpha', versionCode: '336', status: 'completed', expectSuperseded: ['334'] });
      expect(r.sent.map((x) => x.versionCodes)).toEqual([['336']]);
      expect(world.calls.filter((c) => c.op === 'promote')).toHaveLength(1);
    });

    it('a second edit_invalid is not retried again', async () => {
      injectFault(world, { op: 'promote.commit', kind: 'edit_invalid', code: 'editNotFound', times: 2 });
      await expectStoreError(
        store.promote(PKG.tickets, { track: 'alpha', versionCode: '336', status: 'completed', expectSuperseded: ['334'] }),
        ['edit_invalid'],
      );
      expect(world.google[PKG.tickets]?.tracks.find((t) => t.track === 'alpha')?.releases[0]?.versionCodes).toEqual(['334']);
      expect(world.google[PKG.tickets]?.openEdit).toBeNull(); // deleted in finally
    });

    it('unknown package → not_found; unknown track → not_found', async () => {
      await expectStoreError(store.readAppState('com.example.nope'), ['not_found']);
      await expectStoreError(store.getTrackTesters(PKG.tickets, 'nope'), ['not_found']);
    });
  });

  describe('commits', () => {
    it('promote to a testing track publishes at once and updates the summaries', async () => {
      const r = await store.promote(PKG.tickets, { track: 'beta', versionCode: '335', status: 'completed', expectSuperseded: ['331'] });
      expect(r.superseded.map((x) => x.versionCodes)).toEqual([['331']]);
      const beta = (await store.readAppState(PKG.tickets)).tracks.find((t) => t.track === 'beta');
      expect(beta?.releases).toMatchObject([{ versionCodes: ['335'], status: 'completed', name: '3.4.0' }]);
      expect(await lifecycle(PKG.tickets, 'beta', '335')).toBe('PUBLISHED');
    });

    it('the mock applies planTrackUpdate: a changed track refuses the commit (state_conflict) and changes nothing', async () => {
      const e = await expectStoreError(
        store.promote(PKG.tickets, { track: 'beta', versionCode: '335', status: 'completed', expectSuperseded: [] }),
        ['state_conflict'],
      );
      expect(e.message).toMatch(/Track changed since you confirmed/);
      expect((await store.readAppState(PKG.tickets)).tracks.find((t) => t.track === 'beta')?.releases[0]?.versionCodes).toEqual(['331']);
    });

    it('an unknown versionCode → validation', async () => {
      await expectStoreError(
        store.promote(PKG.tickets, { track: 'beta', versionCode: '999', status: 'completed', expectSuperseded: ['331'] }),
        ['validation'],
      );
    });

    it('a commit while any release is IN_REVIEW → state_conflict CHANGES_ALREADY_IN_REVIEW, nothing applied', async () => {
      const e = await expectStoreError(
        store.promote(PKG.kiosk, { track: 'internal', versionCode: '11', status: 'completed', expectSuperseded: ['10'] }),
        ['state_conflict'],
      );
      expect(e.code).toBe(CHANGES_ALREADY_IN_REVIEW);
      expect(e.message).toBe(IN_REVIEW_MESSAGE);
      expect(world.calls.filter((c) => c.op === 'promote')).toHaveLength(1); // never retried
      expect(world.google[PKG.kiosk]?.tracks.find((t) => t.track === 'internal')?.releases[0]?.versionCodes).toEqual(['10']);
    });

    it('production commit → IN_REVIEW, +2 delays PUBLISHED; staged start keeps the live completed release', async () => {
      const r = await store.promote(PKG.tickets, {
        track: 'production',
        versionCode: '336',
        status: 'inProgress',
        userFraction: 0.1,
        notes: 'New seats',
        expectSuperseded: ['330'],
      });
      expect(r.sent.map((x) => [x.versionCodes[0], x.status])).toEqual([
        ['320', 'completed'],
        ['336', 'inProgress'],
      ]);
      expect(r.sent[1]?.releaseNotes).toEqual([
        { language: 'en-US', text: 'New seats' },
        { language: 'cs-CZ', text: 'New seats' },
      ]);
      expect(await lifecycle(PKG.tickets, 'production', '336')).toBe('IN_REVIEW');
      expect(await lifecycle(PKG.tickets, 'production', '320')).toBe('PUBLISHED');
      clock.advance(DELAY);
      expect(await lifecycle(PKG.tickets, 'production', '336')).toBe('IN_REVIEW');
      clock.advance(DELAY);
      expect(await lifecycle(PKG.tickets, 'production', '336')).toBe('PUBLISHED');
    });

    it('managed publishing: approval ends at APPROVED_NOT_PUBLISHED', async () => {
      await store.promote(PKG.scanner, { track: 'production', versionCode: '192', status: 'completed', expectSuperseded: [] });
      clock.advance(2 * DELAY);
      expect(await lifecycle(PKG.scanner, 'production', '192')).toBe('APPROVED_NOT_PUBLISHED');
    });

    it('[reject] in the release notes ends in NOT_APPROVED', async () => {
      await store.promote(PKG.tickets, {
        track: 'production',
        versionCode: '336',
        status: 'inProgress',
        userFraction: 0.1,
        notes: 'please [reject]',
        expectSuperseded: ['330'],
      });
      clock.advance(2 * DELAY);
      expect(await lifecycle(PKG.tickets, 'production', '336')).toBe('NOT_APPROVED');
    });

    it("advanceReview decides now; 'reject' forces NOT_APPROVED", async () => {
      await store.promote(PKG.tickets, { track: 'production', versionCode: '336', status: 'inProgress', userFraction: 0.1, expectSuperseded: ['330'] });
      expect(advanceReview(world, 'google', PKG.tickets, 'reject')).toEqual(['play:production:336:DECIDE']);
      expect(await lifecycle(PKG.tickets, 'production', '336')).toBe('NOT_APPROVED');
      expect(world.scheduled).toEqual([]);
    });

    it('a seeded IN_REVIEW release is decided by advanceReview and then appears on the track', async () => {
      advanceReview(world, 'google', PKG.kiosk);
      expect(await lifecycle(PKG.kiosk, 'production', '10')).toBe('PUBLISHED');
      expect((await productionOf(PKG.kiosk)).map((r) => r.versionCodes)).toEqual([['10']]);
    });

    it('a seeded APPROVED_NOT_PUBLISHED release is published by advanceReview (Console publish)', async () => {
      advanceReview(world, 'google', PKG.scanner);
      expect(await lifecycle(PKG.scanner, 'production', '190')).toBe('PUBLISHED');
    });

    it('rollout ops keep the review state: set 50 % → halt → hotfix supersede keeps the completed fallback', async () => {
      await store.updateRollout(PKG.tickets, { track: 'production', versionCodes: ['330'], op: 'set_fraction', userFraction: 0.5 });
      await store.updateRollout(PKG.tickets, { track: 'production', versionCodes: ['330'], op: 'halt' });
      expect(await productionOf(PKG.tickets)).toMatchObject([
        { versionCodes: ['320'], status: 'completed' },
        { versionCodes: ['330'], status: 'halted', userFraction: 0.5 },
      ]);
      expect(await lifecycle(PKG.tickets, 'production', '330')).toBe('PUBLISHED');
      await store.promote(PKG.tickets, { track: 'production', versionCode: '336', status: 'inProgress', userFraction: 0.1, expectSuperseded: ['330'] });
      expect((await productionOf(PKG.tickets)).map((r) => r.versionCodes[0])).toEqual(['320', '336']);
    });

    it('wallet: resume the halted rollout, then complete it (the older completed release retires)', async () => {
      await store.updateRollout(PKG.wallet, { track: 'production', versionCodes: ['199'], op: 'resume' });
      expect(await productionOf(PKG.wallet)).toMatchObject([{ status: 'completed' }, { status: 'inProgress', userFraction: 0.2 }]);
      const r = await store.updateRollout(PKG.wallet, { track: 'production', versionCodes: ['199'], op: 'complete' });
      expect(r.retired.map((x) => x.versionCodes)).toEqual([['198']]);
      expect(await productionOf(PKG.wallet)).toMatchObject([{ versionCodes: ['199'], status: 'completed', userFraction: null }]);
    });

    it('a NOT_APPROVED release is superseded by a new promote', async () => {
      const r = await store.promote(PKG.wallet, { track: 'beta', versionCode: '201', status: 'completed', expectSuperseded: ['200'] });
      expect(r.superseded.map((x) => x.versionCodes)).toEqual([['200']]);
      expect(await lifecycle(PKG.wallet, 'beta', '201')).toBe('PUBLISHED');
      expect(await lifecycle(PKG.wallet, 'beta', '200')).toBeUndefined();
    });

    it('a failed releases.list is stored per track as { error }', async () => {
      injectFault(world, { op: 'releases.list', kind: 'permission' });
      const state = await store.readAppState(PKG.tickets);
      expect(state.summaries.production).toMatchObject({ error: { kind: 'permission' } });
      expect(Array.isArray(state.summaries.beta)).toBe(true);
      expect(state.summaries.internal).toBeUndefined();
    });
  });

  describe('reads', () => {
    it('getReleaseContext lists bundles with sha256, languages and production summaries', async () => {
      const rc = await store.getReleaseContext(PKG.tickets);
      expect(rc.bundles.map((b) => b.versionCode)).toContain('336');
      expect(rc.bundles[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(rc).toMatchObject({ languages: ['en-US', 'cs-CZ'], defaultLanguage: 'en-US' });
      expect(rc.productionSummaries).toHaveLength(2);
    });

    it('getReleaseContext lists the APKs of the same edit', async () => {
      const rc = await store.getReleaseContext(PKG.tickets);
      expect(rc.apks.map((a) => a.versionCode)).toEqual(['300']);
      expect(rc.apks[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect((await store.getReleaseContext(PKG.scanner)).apks).toEqual([]);
    });

    it('listBuilds: bundles then apks with deterministic sha256, tracks as readAppState, no edit left open', async () => {
      const inv = await store.listBuilds(PKG.tickets);
      expect(inv.artifacts.filter((a) => a.type === 'apk').map((a) => a.versionCode)).toEqual(['300']);
      expect(inv.artifacts.filter((a) => a.type === 'bundle').map((a) => a.versionCode)).toEqual(world.google[PKG.tickets]?.bundles);
      expect(inv.artifacts.every((a) => /^[0-9a-f]{64}$/.test(a.sha256 ?? ''))).toBe(true);
      expect(inv.tracks).toEqual((await store.readAppState(PKG.tickets)).tracks);
      expect(inv.tracks.some((t) => t.track === 'partners')).toBe(true);
      expect(await store.listBuilds(PKG.tickets)).toEqual(inv);
      expect(world.google[PKG.tickets]?.openEdit).toBeNull();
      await expectStoreError(store.listBuilds('com.example.unknown'), ['not_found']);
    });

    it('an APK versionCode is promotable', async () => {
      const r = await store.promote(PKG.tickets, { track: 'partners', versionCode: '300', status: 'draft', expectSuperseded: [] });
      expect(r.sent.some((x) => x.versionCodes.includes('300'))).toBe(true);
    });

    it('there is no tester write method (the API has none)', () => {
      expect(Object.keys(store).filter((k) => /tester/i.test(k))).toEqual(['getTrackTesters']);
    });

    it('getTrackTesters returns the tester Google Groups', async () => {
      expect(await store.getTrackTesters(PKG.tickets, 'beta')).toEqual({ googleGroups: ['acme-public-beta@googlegroups.com'] });
      expect(await store.getTrackTesters(PKG.tickets, 'production')).toEqual({ googleGroups: [] });
    });

    it('bad credentials fail every call with auth', async () => {
      const bad = createMockGoogleStore({ credentials: { clientEmail: 'bad@x.iam.gserviceaccount.com' }, accountId: 'acc-1', world });
      await expectStoreError(bad.readAppState(PKG.tickets), ['auth']);
    });
  });
});
