import { beforeEach, describe, expect, it } from 'vitest';
import type { AppleStore } from '@/lib/stores/apple/interface';
import { createMockAppleStore } from '@/lib/stores/mock/apple';
import { FIXTURE_IDS, MOCK_BAD_APPLE_KEY_ID, type MockWorld, seedFixture } from '@/lib/stores/mock/fixture';
import { advanceReview } from '@/lib/stores/mock/transitions';
import { createMockWorld, injectFault } from '@/lib/stores/mock/world';
import { type FakeClock, createFakeClock } from '@/test/fake-clock';
import { appleContract, expectStoreError } from './apple.contract';

const APP = FIXTURE_IDS.apple;
const DELAY = 1000;

appleContract('mock', async () => {
  const clock = createFakeClock();
  const world = createMockWorld(seedFixture(), { clock: clock.now, reviewDelayMs: DELAY });
  return {
    store: createMockAppleStore({ credentials: { keyId: 'MOCK000001' }, world }),
    badStore: createMockAppleStore({ credentials: { keyId: MOCK_BAD_APPLE_KEY_ID }, world }),
    appId: APP.tickets,
    manualGroupId: FIXTURE_IDS.appleGroups.ticketsQa,
    testerEmail: 'dave@acme.example',
    mutations: true,
  };
});

describe('Apple mock rules and timed transitions (store-adapter.md §5)', () => {
  let clock: FakeClock;
  let world: MockWorld;
  let store: AppleStore;

  beforeEach(() => {
    clock = createFakeClock();
    world = createMockWorld(seedFixture(), { clock: clock.now, reviewDelayMs: DELAY });
    store = createMockAppleStore({ credentials: { keyId: 'MOCK000001' }, world });
  });

  const versionState = async (appId: string, versionId: string) =>
    (await store.readAppState(appId)).versions.find((v) => v.id === versionId)?.state;
  const openSubmission = async (appId: string) => (await store.getReleaseContext(appId)).submissions[0];

  /** Kiosk-like fresh version on Tickets: the draft 3.3.1 already has build 420. */
  async function submitTicketsDraft(whatsNew = 'Bug fixes'): Promise<string> {
    await store.setWhatsNew('asv-t-331', whatsNew);
    const { submissionId } = await store.submitForReview(APP.tickets, 'asv-t-331');
    return submissionId;
  }

  describe('TestFlight', () => {
    it('add/remove build on a hasAccessToAllBuilds group → state_conflict', async () => {
      await expectStoreError(store.addBuildToGroup('bg-t-team', 'b-t-420'), ['state_conflict']);
      await expectStoreError(store.removeBuildFromGroup('bg-t-team', 'b-t-415'), ['state_conflict']);
    });

    it('an INTERNAL_ONLY build cannot join an external group → validation', async () => {
      const b = world.apple[APP.tickets]?.builds.find((x) => x.id === 'b-t-420');
      if (b) b.audience = 'INTERNAL_ONLY';
      await expectStoreError(store.addBuildToGroup('bg-t-public', 'b-t-420'), ['validation']);
      await expect(store.addBuildToGroup('bg-t-qa', 'b-t-420')).resolves.toBeUndefined();
    });

    it('an internal-group tester must be an App Store Connect user; findAscUser reads ascUsers', async () => {
      const e = await expectStoreError(store.addTester(APP.tickets, 'bg-t-qa', { email: 'stranger@example.com' }), [
        'state_conflict',
      ]);
      expect(e.code).toBe('STATE_ERROR');
      expect(e.message).toMatch(/Tester\(s\) cannot be assigned/);
      expect(await store.findAscUser('DAVE@acme.example')).toEqual({ id: 'ascu-dave@acme.example', username: 'dave@acme.example' });
      expect(await store.findAscUser('stranger@example.com')).toBeNull();
      // external groups accept anyone
      await expect(store.addTester(APP.tickets, 'bg-t-public', { email: 'stranger@example.com' })).resolves.toMatchObject({
        state: 'INVITED',
      });
    });

    it('testers are one record per email across the account: addTester links, never duplicates', async () => {
      const t = await store.addTester(APP.tickets, 'bg-t-public', { email: 'Frank@Example.com' });
      expect(t.id).toBe('bt-20'); // Frank already tests Acme Wallet
      const again = await store.addTester(APP.tickets, 'bg-t-public', { email: 'frank@example.com' });
      expect(again.id).toBe('bt-20');
      expect((await store.listGroupTesters('bg-t-public')).filter((x) => x.id === 'bt-20')).toHaveLength(1);
      await store.removeTester('bg-t-public', 'bt-20');
      expect((await store.listGroupTesters('bg-w-ext')).some((x) => x.id === 'bt-20')).toBe(true); // group only
    });

    it('beta review: WAITING_FOR_BETA_REVIEW → IN_BETA_REVIEW → BETA_APPROVED on the clock', async () => {
      await store.addBuildToGroup('bg-t-public', 'b-t-420');
      await expect(store.submitBetaReview('b-t-420')).resolves.toEqual({ state: 'WAITING_FOR_REVIEW' });
      const ext = async () => (await store.readAppState(APP.tickets)).builds.find((b) => b.id === 'b-t-420')?.externalState;
      expect(await ext()).toBe('WAITING_FOR_BETA_REVIEW');
      clock.advance(DELAY);
      expect(await ext()).toBe('IN_BETA_REVIEW');
      clock.advance(DELAY);
      expect(await ext()).toBe('BETA_APPROVED');
    });

    it('beta review refused outside an external group and without test information', async () => {
      await expectStoreError(store.submitBetaReview('b-t-420'), ['state_conflict']);
      const kiosk = world.apple[APP.kiosk];
      kiosk?.groups.push({ id: 'bg-k-ext', name: 'Ext', isInternal: false, hasAccessToAllBuilds: false, publicLinkEnabled: false, publicLink: null });
      await store.addBuildToGroup('bg-k-ext', 'b-k-1');
      await expectStoreError(store.submitBetaReview('b-k-1'), ['validation']);
      expect((await store.betaReviewPrecheck(APP.kiosk, 'b-k-1')).blockers).toHaveLength(1);
    });

    it('declareEncryption answers MISSING_EXPORT_COMPLIANCE once', async () => {
      expect((await store.betaReviewPrecheck(APP.scanner, 'b-s-191')).blockers[0]).toMatch(/encryption/);
      await store.declareEncryption('b-s-191', false);
      const b = (await store.readAppState(APP.scanner)).builds.find((x) => x.id === 'b-s-191');
      expect(b).toMatchObject({ usesNonExemptEncryption: false, externalState: 'READY_FOR_BETA_SUBMISSION' });
      await expectStoreError(store.declareEncryption('b-s-191', false), ['state_conflict']);
    });
  });

  describe('versions', () => {
    it('a second editable version → state_conflict', async () => {
      await expectStoreError(store.createVersion(APP.tickets, { versionString: '3.4.0', releaseType: 'MANUAL' }), [
        'state_conflict',
      ]);
    });

    it("whatsNew on an app's first version → validation", async () => {
      await expectStoreError(store.setWhatsNew('asv-k-100', 'Hello'), ['validation']);
    });

    it('createVersion copies locales; setWhatsNew reports progress and is idempotent', async () => {
      // Scanner: release 1.9.0 so a new version can be created
      await store.releaseVersion('asv-s-190');
      clock.advance(DELAY);
      const v = await store.createVersion(APP.scanner, { versionString: '1.9.1', releaseType: 'AFTER_APPROVAL', buildId: 'b-s-191' });
      expect(v).toMatchObject({ state: 'PREPARE_FOR_SUBMISSION', releaseType: 'AFTER_APPROVAL', build: { id: 'b-s-191' } });
      const progress: unknown[] = [];
      expect(await store.setWhatsNew(v.id, 'Faster scans', (p) => void progress.push(p))).toEqual({ locales: ['en-US'] });
      expect(progress).toEqual([{ locales: ['en-US'] }]);
      expect((await store.getReleaseContext(APP.scanner)).localizations).toMatchObject([{ locale: 'en-US', whatsNew: 'Faster scans' }]);
    });

    it('setWhatsNew failing midway carries progress; a re-run completes', async () => {
      // the first locale passes; its progress report arms a fault for the second
      let calls = 0;
      const e = await expectStoreError(
        store.setWhatsNew('asv-t-331', 'Bug fixes', () => {
          calls += 1;
          injectFault(world, { op: 'setWhatsNew.locale', kind: 'transient' });
        }),
        ['transient'],
      );
      expect(calls).toBe(1);
      expect(e.progress).toEqual({ locales: ['en-US'] });
      await expect(store.setWhatsNew('asv-t-331', 'Bug fixes')).resolves.toEqual({ locales: ['en-US', 'cs'] });
    });

    it('release only from PENDING_DEVELOPER_RELEASE; phased DELETE only while INACTIVE; PATCH only when live', async () => {
      await expectStoreError(store.releaseVersion('asv-t-331'), ['state_conflict']);
      await expectStoreError(store.disablePhasedRelease('pr-t-320'), ['state_conflict']);
      await expectStoreError(store.setPhasedState('pr-s-190', 'PAUSED'), ['state_conflict']);
      await store.setPhasedState('pr-t-320', 'PAUSED');
      await expectStoreError(store.setPhasedState('pr-t-320', 'PAUSED'), ['state_conflict']);
      await store.setPhasedState('pr-t-320', 'ACTIVE');
      await store.setPhasedState('pr-t-320', 'COMPLETE');
      await expectStoreError(store.setPhasedState('pr-t-320', 'ACTIVE'), ['state_conflict']);
    });

    it('enable/disable phased release on the draft', async () => {
      const { phasedId } = await store.enablePhasedRelease('asv-t-331');
      await expectStoreError(store.enablePhasedRelease('asv-t-331'), ['state_conflict']);
      await store.disablePhasedRelease(phasedId);
      expect((await store.readAppState(APP.tickets)).versions.find((v) => v.id === 'asv-t-331')?.phased).toBeNull();
    });

    it('release request → PROCESSING_FOR_DISTRIBUTION → live; old live replaced; armed phased starts', async () => {
      await store.releaseVersion('asv-s-190');
      expect(await versionState(APP.scanner, 'asv-s-190')).toBe('PROCESSING_FOR_DISTRIBUTION');
      clock.advance(DELAY);
      const versions = (await store.readAppState(APP.scanner)).versions;
      expect(versions.find((v) => v.id === 'asv-s-190')).toMatchObject({
        state: 'READY_FOR_DISTRIBUTION',
        phased: { state: 'ACTIVE', day: 1 },
      });
      expect(versions.find((v) => v.id === 'asv-s-182')?.state).toBe('REPLACED_WITH_NEW_VERSION');
    });
  });

  describe('review submissions', () => {
    it('submit → WAITING_FOR_REVIEW, +1 delay IN_REVIEW, +2 delays PENDING_DEVELOPER_RELEASE (MANUAL)', async () => {
      const sid = await submitTicketsDraft();
      expect(await versionState(APP.tickets, 'asv-t-331')).toBe('WAITING_FOR_REVIEW');
      expect((await openSubmission(APP.tickets))?.state).toBe('WAITING_FOR_REVIEW');
      clock.advance(DELAY);
      expect(await versionState(APP.tickets, 'asv-t-331')).toBe('IN_REVIEW');
      clock.advance(DELAY);
      expect(await versionState(APP.tickets, 'asv-t-331')).toBe('PENDING_DEVELOPER_RELEASE');
      expect((await store.getReleaseContext(APP.tickets)).submissions.some((s) => s.id === sid)).toBe(false);
    });

    it('AFTER_APPROVAL goes live on approval; an armed phased release starts at day 1', async () => {
      await store.updateVersion('asv-t-331', { releaseType: 'AFTER_APPROVAL' });
      await store.enablePhasedRelease('asv-t-331');
      await submitTicketsDraft();
      clock.advance(2 * DELAY);
      const versions = (await store.readAppState(APP.tickets)).versions;
      expect(versions.find((v) => v.id === 'asv-t-331')).toMatchObject({ state: 'READY_FOR_DISTRIBUTION', phased: { state: 'ACTIVE', day: 1 } });
      expect(versions.find((v) => v.id === 'asv-t-320')?.state).toBe('REPLACED_WITH_NEW_VERSION');
    });

    it("[reject] in What's New ends in REJECTED with an UNRESOLVED_ISSUES submission and a REJECTED item", async () => {
      await submitTicketsDraft('Please [reject] this');
      clock.advance(2 * DELAY);
      expect(await versionState(APP.tickets, 'asv-t-331')).toBe('REJECTED');
      const sub = await openSubmission(APP.tickets);
      expect(sub).toMatchObject({ state: 'UNRESOLVED_ISSUES', items: [{ state: 'REJECTED', versionId: 'asv-t-331' }] });
    });

    it("advanceReview(…, 'reject') forces a rejection; advanceReview applies the next step now", async () => {
      await submitTicketsDraft();
      expect(advanceReview(world, 'apple', APP.tickets)).toEqual([expect.stringMatching(/:IN_REVIEW$/)]);
      expect(await versionState(APP.tickets, 'asv-t-331')).toBe('IN_REVIEW');
      expect(advanceReview(world, 'apple', APP.tickets, 'reject')).toEqual([expect.stringMatching(/:DECIDE$/)]);
      expect(await versionState(APP.tickets, 'asv-t-331')).toBe('REJECTED');
      expect(world.scheduled).toEqual([]);
    });

    it("advanceReview(…, 'approve') overrides a [reject] marker and decides a waiting submission in one call", async () => {
      await submitTicketsDraft('[reject]');
      expect(advanceReview(world, 'apple', APP.tickets, 'approve')).toHaveLength(2);
      expect(await versionState(APP.tickets, 'asv-t-331')).toBe('PENDING_DEVELOPER_RELEASE');
    });

    it('submitForReview refuses while UNRESOLVED_ISSUES, in review, and while CANCELING', async () => {
      await expectStoreError(store.submitForReview(APP.wallet, 'asv-w-200'), ['state_conflict']);
      await submitTicketsDraft();
      const inReview = await expectStoreError(store.submitForReview(APP.tickets, 'asv-t-331'), ['state_conflict']);
      expect(inReview.message).toBe('Already in review');
      const sid = (await openSubmission(APP.tickets))?.id ?? '';
      await store.cancelReview(sid);
      const settling = await expectStoreError(store.submitForReview(APP.tickets, 'asv-t-331'), ['state_conflict']);
      expect(settling.message).toMatch(/still settling/);
      await expectStoreError(store.cancelReview(sid), ['state_conflict']);
    });

    it.each(['WAITING_FOR_REVIEW', 'IN_REVIEW', 'UNRESOLVED_ISSUES'])(
      'a %s submission without an app version (in-app event) does not block submitForReview',
      async (state) => {
        world.apple[APP.tickets]?.submissions.push({ id: 'rs-ev', state, versionId: null, items: [{ id: 'rsi-ev', state: 'REJECTED', versionId: null }] });
        const sid = await submitTicketsDraft();
        expect(sid).not.toBe('rs-ev');
        expect(await versionState(APP.tickets, 'asv-t-331')).toBe('WAITING_FOR_REVIEW');
      },
    );

    it('a draft holding only non-version items is left alone; one also holding the version is refused', async () => {
      const app = world.apple[APP.tickets];
      const event = { id: 'rs-ev', state: 'READY_FOR_REVIEW', versionId: null, items: [{ id: 'rsi-ev', state: 'READY_FOR_REVIEW', versionId: null }] };
      app?.submissions.push(event);
      await store.setWhatsNew('asv-t-331', 'Bug fixes');
      injectFault(world, { op: 'submitForReview.submit', kind: 'transient' });
      const e = await expectStoreError(store.submitForReview(APP.tickets, 'asv-t-331'), ['transient']);
      expect(e.progress?.submissionId).not.toBe('rs-ev');
      expect(event).toMatchObject({ state: 'READY_FOR_REVIEW', items: [{ id: 'rsi-ev' }] });
      // a draft that now holds the version AND the event would submit both: refused
      const draft = app?.submissions.find((s) => s.id === e.progress?.submissionId);
      draft?.items.push({ id: 'rsi-ev-2', state: 'READY_FOR_REVIEW', versionId: null });
      const refused = await expectStoreError(store.submitForReview(APP.tickets, 'asv-t-331'), ['state_conflict']);
      expect(refused.message).toMatch(/also holds 1 item\(s\) that are not an app version/);
      expect(draft?.state).toBe('READY_FOR_REVIEW');
    });

    it('cancelReview → CANCELING (version stays WAITING_FOR_REVIEW), +1 delay COMPLETE and DEVELOPER_REJECTED', async () => {
      const sid = await submitTicketsDraft();
      await store.cancelReview(sid);
      expect((await openSubmission(APP.tickets))?.state).toBe('CANCELING');
      expect(await versionState(APP.tickets, 'asv-t-331')).toBe('WAITING_FOR_REVIEW');
      clock.advance(DELAY);
      expect(await openSubmission(APP.tickets)).toBeUndefined();
      expect(await versionState(APP.tickets, 'asv-t-331')).toBe('DEVELOPER_REJECTED');
      clock.advance(5 * DELAY); // the cancelled review never decides
      expect(await versionState(APP.tickets, 'asv-t-331')).toBe('DEVELOPER_REJECTED');
      // and the version can be submitted again
      await expect(store.submitForReview(APP.tickets, 'asv-t-331')).resolves.toMatchObject({ reused: false });
    });

    it('a submit failing after the item was created leaves a READY_FOR_REVIEW draft that the re-run reuses', async () => {
      injectFault(world, { op: 'submitForReview.submit', kind: 'transient' });
      const progress: Record<string, unknown>[] = [];
      const e = await expectStoreError(
        store.submitForReview(APP.tickets, 'asv-t-331', (p) => void progress.push(p)),
        ['transient'],
      );
      expect(e.progress).toMatchObject({ itemCreated: true });
      const sid = e.progress?.submissionId;
      expect(progress).toEqual([{ submissionId: sid }, { submissionId: sid, itemCreated: true }]);
      expect(await versionState(APP.tickets, 'asv-t-331')).toBe('READY_FOR_REVIEW');
      expect(await openSubmission(APP.tickets)).toMatchObject({ id: sid, state: 'READY_FOR_REVIEW', items: [{ versionId: 'asv-t-331' }] });

      const again = await store.submitForReview(APP.tickets, 'asv-t-331');
      expect(again).toEqual({ submissionId: sid, reused: true });
      expect((await openSubmission(APP.tickets))?.items).toHaveLength(1);
    });

    it('resolve & resubmit an UNRESOLVED_ISSUES submission → back in review → approved', async () => {
      const progress: unknown[] = [];
      expect(await store.resolveAndResubmit('rs-w-1', (p) => void progress.push(p))).toEqual({ resolvedItemIds: ['rsi-w-1'] });
      expect(progress).toEqual([{ submissionId: 'rs-w-1', resolvedItemIds: ['rsi-w-1'] }]);
      expect(await versionState(APP.wallet, 'asv-w-200')).toBe('WAITING_FOR_REVIEW');
      await expectStoreError(store.resolveAndResubmit('rs-w-1'), ['state_conflict']);
      clock.advance(2 * DELAY);
      expect(await versionState(APP.wallet, 'asv-w-200')).toBe('PENDING_DEVELOPER_RELEASE');
    });

    it('ACCEPTED fixture: removing the rejected item completes the submission → PENDING_DEVELOPER_RELEASE', async () => {
      await store.removeSubmissionItem('rsi-p-2');
      expect(await openSubmission(APP.promo)).toBeUndefined();
      expect(await versionState(APP.promo, 'asv-p-120')).toBe('PENDING_DEVELOPER_RELEASE');
      await expectStoreError(store.removeSubmissionItem('rsi-p-2'), ['state_conflict']);
    });

    it('removing the only (rejected) version item returns the version to DEVELOPER_REJECTED', async () => {
      await store.removeSubmissionItem('rsi-w-1');
      expect(await openSubmission(APP.wallet)).toBeUndefined();
      expect(await versionState(APP.wallet, 'asv-w-200')).toBe('DEVELOPER_REJECTED');
    });

    it('a seeded beta review is decided by advanceReview even though nothing was scheduled', async () => {
      advanceReview(world, 'apple', APP.promo, 'reject');
      const b = (await store.readAppState(APP.promo)).builds.find((x) => x.id === 'b-p-121');
      expect(b).toMatchObject({ externalState: 'BETA_REJECTED', betaReview: { state: 'REJECTED' } });
    });
  });

  describe('faults, call log and isolation', () => {
    it('injected faults fire the given number of times and every call is logged', async () => {
      injectFault(world, { op: 'apple:readAppState', kind: 'rate_limited', times: 2 });
      await expectStoreError(store.readAppState(APP.tickets), ['rate_limited']);
      await expectStoreError(store.readAppState(APP.tickets), ['rate_limited']);
      await expect(store.readAppState(APP.tickets)).resolves.toBeDefined();
      expect(world.calls.filter((c) => c.op === 'readAppState')).toHaveLength(3);
      expect(world.calls[0]).toEqual({ store: 'apple', op: 'readAppState', args: [APP.tickets] });
    });

    it('returned objects are copies: mutating them never changes the world', async () => {
      const state = await store.readAppState(APP.tickets);
      state.versions.length = 0;
      expect((await store.readAppState(APP.tickets)).versions).toHaveLength(3);
    });

    it('unknown ids → not_found', async () => {
      await expectStoreError(store.listGroupTesters('bg-nope'), ['not_found']);
      await expectStoreError(store.releaseVersion('asv-nope'), ['not_found']);
      await expectStoreError(store.removeSubmissionItem('rsi-nope'), ['not_found']);
    });
  });
});
