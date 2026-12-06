import { beforeEach, describe, expect, it } from 'vitest';
import { addDays } from '@/lib/domain/stats/dates';
import type { AppleStore } from '@/lib/stores/apple/interface';
import type { AppleReportOutcome, AppleStatsInput } from '@/lib/stores/apple/types';
import { createMockAppleStore } from '@/lib/stores/mock/apple';
import { MOCK_REPUBLISH_FACTOR, MOCK_REPUBLISH_FAULT } from '@/lib/stores/mock/apple-stats';
import {
  FIXTURE_IDS,
  MOCK_BAD_APPLE_KEY_ID,
  MOCK_STATS,
  type MockWorld,
  mockStatValue,
  seedFixture,
} from '@/lib/stores/mock/fixture';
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
    statsSetup: true,
    statsRecreate: true,
    statsSetupAppId: APP.scanner,
    publicLinkGroupId: 'bg-t-public',
    expireBuildId: 'b-t-355',
    inviteEmail: 'frank@acme.example',
    users: true,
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

    it('an internal-group tester must be an App Store Connect user of the app; findAscUser reads team users', async () => {
      const e = await expectStoreError(store.addTester(APP.tickets, 'bg-t-qa', { email: 'stranger@example.com' }), [
        'state_conflict',
      ]);
      expect(e.code).toBe('STATE_ERROR');
      expect(e.message).toMatch(/Tester\(s\) cannot be assigned/);
      expect(await store.findAscUser('DAVE@acme.example')).toEqual({ id: 'ascu-dave', username: 'dave@acme.example' });
      expect(await store.findAscUser('stranger@example.com')).toBeNull();
      // a team user without the app in visibleApps is not an App Store Connect user of that app (qa: Scanner only)
      await expectStoreError(store.addTester(APP.tickets, 'bg-t-qa', { email: 'qa@acme.example' }), ['state_conflict']);
      // allAppsVisible counts for every app; visibleApps for the listed apps
      await expect(store.addTester(APP.tickets, 'bg-t-qa', { email: 'alice@acme.example' })).resolves.toMatchObject({
        email: 'alice@acme.example',
      });
      await expect(store.addTester(APP.scanner, 'bg-s-int', { email: 'QA@acme.example' })).resolves.toMatchObject({
        id: 'bt-10',
      });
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
      kiosk?.groups.push({
        id: 'bg-k-ext',
        name: 'Ext',
        isInternal: false,
        hasAccessToAllBuilds: false,
        publicLinkEnabled: false,
        publicLink: null,
        publicLinkId: null,
        publicLinkLimitEnabled: false,
        publicLinkLimit: null,
      });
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

// ── usage stats (docs/design/stats.md §8) ──────────────────────────────────────────────────────────────────

describe('Apple mock usage stats (stats.md §8)', () => {
  let clock: FakeClock;
  let world: MockWorld;
  let store: AppleStore;
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  /** FIXED_NOW = 2026-10-12T10:00Z: the 06:00 instance of 2026-10-12 exists */
  const TODAY = '2026-10-12';

  beforeEach(() => {
    clock = createFakeClock();
    world = createMockWorld(seedFixture(), { clock: clock.now, reviewDelayMs: DELAY });
    store = createMockAppleStore({ credentials: { keyId: 'MOCK000001' }, world });
  });

  const ok = (o: AppleReportOutcome) => {
    if ('error' in o) throw new Error(`unexpected report error: ${o.error.message}`);
    return o;
  };
  async function fetchFor(appId: string, over: Partial<AppleStatsInput> = {}) {
    const req = await store.findStatsRequest(appId);
    if (!req) throw new Error('no request');
    return store.fetchStats({ appId, requestId: req.id, reportIds: {}, seen: {}, ...over });
  }
  const value = (rows: { metric: string; date: string; value: number }[], metric: string, date: string) =>
    rows.find((r) => r.metric === metric && r.date === date)?.value;

  it('tickets: ONGOING request with 40 daily instances; reports picked by the observed names', async () => {
    expect(await store.findStatsRequest(APP.tickets)).toEqual({ id: expect.any(String), stoppedDueToInactivity: false });
    const r = await fetchFor(APP.tickets);
    const dl = ok(r.reports.downloads);
    const se = ok(r.reports.sessions);
    expect(dl.reportId).toMatch(/^r12-/);
    expect(se.reportId).toMatch(/^r25-/);
    expect(dl.processed).toHaveLength(MOCK_STATS.historyDays);
    expect(dl.processed.at(-1)?.processingDate).toBe(TODAY);
    expect(dl.processed[0]?.processingDate).toBe(addDays(TODAY, -(MOCK_STATS.historyDays - 1)));
    expect(r.rateLimit).toEqual({ limit: 3500, remaining: 3500 });
  });

  it('instance D holds D−2 final and D−1 provisional (−10 %); the next day replaces the provisional value', async () => {
    const dl = ok((await fetchFor(APP.tickets)).reports.downloads);
    const final = (date: string) => mockStatValue(APP.tickets, 'apple_first_time_downloads', date) ?? -1;
    expect(value(dl.rows, 'apple_first_time_downloads', addDays(TODAY, -2))).toBe(final(addDays(TODAY, -2)));
    expect(value(dl.rows, 'apple_first_time_downloads', addDays(TODAY, -1))).toBe(Math.round(final(addDays(TODAY, -1)) * 0.9));
    expect(dl.rows.find((x) => x.date === addDays(TODAY, -1))?.processingDate).toBe(TODAY);
    expect(dl.rows.some((x) => x.date === TODAY)).toBe(false);

    clock.advance(DAY);
    const next = ok(
      (
        await fetchFor(APP.tickets, {
          reportIds: { downloads: dl.reportId },
          seen: { downloads: Object.fromEntries(dl.processed.map((p) => [p.id, p.processingDate])) },
        })
      ).reports.downloads,
    );
    expect(next.processed.map((p) => p.processingDate)).toEqual([addDays(TODAY, 1)]);
    expect(value(next.rows, 'apple_first_time_downloads', addDays(TODAY, -1))).toBe(final(addDays(TODAY, -1)));
    expect(value(next.rows, 'apple_redownloads', TODAY)).toBe(
      Math.round((mockStatValue(APP.tickets, 'apple_redownloads', TODAY) ?? -1) * 0.9),
    );
  });

  it('a scheduled run before 06:00 UTC sees D−1 as the newest instance', async () => {
    clock.set(`${TODAY}T04:30:00Z`);
    const dl = ok((await fetchFor(APP.tickets)).reports.downloads);
    expect(dl.processed.at(-1)?.processingDate).toBe(addDays(TODAY, -1));
  });

  it('incremental: seen ids are skipped and every downloaded instance is logged', async () => {
    const first = ok((await fetchFor(APP.tickets, { maxInstances: 5 })).reports.downloads);
    expect(first.processed).toHaveLength(5);
    world.calls.length = 0;
    const seen = { downloads: Object.fromEntries(first.processed.slice(0, 4).map((p) => [p.id, p.processingDate])) };
    const second = ok((await fetchFor(APP.tickets, { maxInstances: 5, seen, reportIds: { downloads: first.reportId } })).reports.downloads);
    expect(second.processed).toEqual(first.processed.slice(4));
    const fetched = world.calls.filter((c) => c.op === 'fetchStats.instance' && c.args[0] === 'downloads');
    expect(fetched.map((c) => c.args[1])).toEqual([first.processed[4]?.id]);
  });

  it('apple.instance.republish adds an instance with an existing processingDate and corrected values; it wins the Date', async () => {
    const first = ok((await fetchFor(APP.tickets)).reports.downloads);
    injectFault(world, { op: MOCK_REPUBLISH_FAULT, kind: 'unknown' });
    const seen = { downloads: Object.fromEntries(first.processed.map((p) => [p.id, p.processingDate])) };
    const r = await fetchFor(APP.tickets, { seen, reportIds: { downloads: first.reportId } });
    const dl = ok(r.reports.downloads);
    expect(dl.processed).toHaveLength(1);
    expect(dl.processed[0]?.processingDate).toBe(TODAY);
    expect(dl.processed[0]?.id).not.toBe(first.processed.at(-1)?.id);
    expect((dl.processed[0]?.id ?? '') > (first.processed.at(-1)?.id ?? '')).toBe(true); // later in processing order
    const final = mockStatValue(APP.tickets, 'apple_first_time_downloads', addDays(TODAY, -2)) ?? -1;
    expect(value(dl.rows, 'apple_first_time_downloads', addDays(TODAY, -2))).toBe(Math.round(final * MOCK_REPUBLISH_FACTOR));
    expect(ok(r.reports.sessions).processed.some((p) => p.id.includes('-r'))).toBe(true);
    // consumed once
    const again = ok((await fetchFor(APP.tickets, { seen: { downloads: { ...seen.downloads, [dl.processed[0]?.id ?? '']: TODAY } } })).reports.downloads);
    expect(again.processed).toEqual([]);
  });

  it('a failing instance (fault fetchStats.instance) is skipped and not processed; 429 there fails the call', async () => {
    injectFault(world, { op: 'fetchStats.instance', kind: 'unknown' });
    const dl = ok((await fetchFor(APP.tickets, { maxInstances: 3 })).reports.downloads);
    expect(dl.processed).toHaveLength(2);
    injectFault(world, { op: 'fetchStats.instance', kind: 'rate_limited' });
    await expectStoreError(fetchFor(APP.tickets, { maxInstances: 3 }), ['rate_limited']);
  });

  it('scanner: no request → POST creates one; collecting until 3 × reviewDelayMs, then daily instances', async () => {
    expect(await store.findStatsRequest(APP.scanner)).toBeNull();
    const req = await store.ensureStatsSetup(APP.scanner, null);
    expect(req.stoppedDueToInactivity).toBe(false);
    expect(await store.findStatsRequest(APP.scanner)).toEqual(req);
    const empty = await fetchFor(APP.scanner);
    expect(empty.reports).toMatchObject({ downloads: { rows: [], processed: [] }, sessions: { rows: [], processed: [] } });

    clock.advance(MOCK_STATS.firstInstanceDelayReviews * DELAY);
    const first = ok((await fetchFor(APP.scanner)).reports.downloads);
    expect(first.processed.map((p) => p.processingDate)).toEqual([TODAY]);

    clock.advance(2 * DAY);
    const later = ok((await fetchFor(APP.scanner)).reports.downloads);
    expect(later.processed.map((p) => p.processingDate)).toEqual([TODAY, addDays(TODAY, 1), addDays(TODAY, 2)]);
  });

  it('wallet: the POST is refused with the observed 403 body → permission', async () => {
    const e = await expectStoreError(store.ensureStatsSetup(APP.wallet, null), ['permission']);
    expect(e).toMatchObject({ code: 'FORBIDDEN_ERROR', httpStatus: 403, message: 'The API key in use does not allow this request' });
    expect(await store.findStatsRequest(APP.wallet)).toBeNull();
  });

  it('promo: sessions below threshold → the sessions report has instances but no rows', async () => {
    const r = await fetchFor(APP.promo, { maxInstances: 3 });
    const se = ok(r.reports.sessions);
    expect(se.processed).toHaveLength(3);
    expect(se.rows).toEqual([]);
    expect(ok(r.reports.downloads).rows.length).toBeGreaterThan(0);
  });

  it('kiosk: stopped due to inactivity → ensureStatsSetup recreates it with a new id', async () => {
    const old = await store.findStatsRequest(APP.kiosk);
    expect(old?.stoppedDueToInactivity).toBe(true);
    const fresh = await store.ensureStatsSetup(APP.kiosk, old);
    expect(fresh.id).not.toBe(old?.id);
    expect(await store.findStatsRequest(APP.kiosk)).toEqual(fresh);
    // the old request id is gone
    await expectStoreError(store.fetchStats({ appId: APP.kiosk, requestId: old?.id ?? '', reportIds: {}, seen: {} }), ['not_found']);
  });

  it('a usable existing request → returned unchanged; a second POST without one → the existing request (409 path)', async () => {
    const req = await store.findStatsRequest(APP.tickets);
    await expect(store.ensureStatsSetup(APP.tickets, req)).resolves.toEqual(req);
    await expect(store.ensureStatsSetup(APP.tickets, null)).resolves.toEqual(req);
  });

  it('cached report ids are honoured; a wrong cached id is resolved again', async () => {
    const req = await store.findStatsRequest(APP.tickets);
    const id = req?.id ?? '';
    const r = await store.fetchStats({
      appId: APP.tickets,
      requestId: id,
      reportIds: { downloads: `r12-${id}`, sessions: `r26-other` },
      seen: {},
      maxInstances: 1,
    });
    expect(ok(r.reports.downloads).reportId).toBe(`r12-${id}`);
    expect(ok(r.reports.sessions).reportId).toBe(`r25-${id}`);
  });

  it('unknown app → not_found; wrong request id → not_found; bad key → auth; faults on the method name', async () => {
    await expectStoreError(store.findStatsRequest('0000000000'), ['not_found']);
    await expectStoreError(store.fetchStats({ appId: APP.tickets, requestId: 'nope', reportIds: {}, seen: {} }), ['not_found']);
    const bad = createMockAppleStore({ credentials: { keyId: MOCK_BAD_APPLE_KEY_ID }, world });
    await expectStoreError(bad.fetchStats({ appId: APP.tickets, requestId: 'x', reportIds: {}, seen: {} }), ['auth']);
    injectFault(world, { op: 'apple:fetchStats', kind: 'rate_limited' });
    await expectStoreError(fetchFor(APP.tickets), ['rate_limited']);
    expect(world.calls.filter((c) => c.op === 'findStatsRequest').length).toBeGreaterThan(0);
  });
});

describe('Apple mock: version train and build visibility (design v2-rework §2.5)', () => {
  let world: MockWorld;
  let store: AppleStore;

  beforeEach(() => {
    const clock = createFakeClock();
    world = createMockWorld(seedFixture(), { clock: clock.now, reviewDelayMs: DELAY });
    store = createMockAppleStore({ credentials: { keyId: 'MOCK000001' }, world });
  });

  it('setVersionBuild with a build of another train → validation; the version keeps its build', async () => {
    // b-t-415 is 3.3.0, the draft is 3.3.1
    const e = await expectStoreError(store.setVersionBuild('asv-t-331', 'b-t-415'), ['validation']);
    expect(e.message).toMatch(/The build's version does not match/);
    const draft = (await store.readAppState(APP.tickets)).versions.find((v) => v.id === 'asv-t-331');
    expect(draft?.build?.id).toBe('b-t-420');
    await expect(store.setVersionBuild('asv-t-331', 'b-t-420')).resolves.toBeUndefined();
  });

  it('renaming a version that holds a build of another train → validation; renaming within the train is fine', async () => {
    await expectStoreError(store.updateVersion('asv-t-331', { versionString: '3.3.2' }), ['validation']);
    expect((await store.readAppState(APP.tickets)).versions.find((v) => v.id === 'asv-t-331')?.versionString).toBe('3.3.1');
  });

  it('createVersion with a build follows the same rule', async () => {
    const w = world.apple[APP.tickets];
    if (!w) throw new Error('seed changed');
    w.versions = w.versions.filter((v) => v.id !== 'asv-t-331'); // no open version left, so createVersion may run
    await expectStoreError(store.createVersion(APP.tickets, { versionString: '3.9.9', releaseType: 'MANUAL', buildId: 'b-t-420' }), [
      'validation',
    ]);
    const v = await store.createVersion(APP.tickets, { versionString: '3.3.1', releaseType: 'MANUAL', buildId: 'b-t-420' });
    expect(v.build?.id).toBe('b-t-420');
  });

  it('readAppState keeps PROCESSING and VALID unexpired builds only', async () => {
    const ids = (await store.readAppState(APP.tickets)).builds.map((b) => b.id);
    expect(ids).toContain('b-t-430'); // PROCESSING
    expect(ids).not.toContain('b-t-360'); // expired
    expect(ids).not.toContain('b-t-355'); // INVALID
    expect(ids).toContain('b-t-418');
  });

  it('getReleaseContext returns builds in every state, newest first, max 50', async () => {
    const builds = (await store.getReleaseContext(APP.tickets)).builds;
    expect(builds.map((b) => b.id)).toEqual(expect.arrayContaining(['b-t-430', 'b-t-418', 'b-t-360', 'b-t-355']));
    const dates = builds.map((b) => b.uploadedDate);
    expect(dates).toEqual([...dates].sort((a, b) => b.localeCompare(a)));
    const tickets = world.apple[APP.tickets];
    if (!tickets) throw new Error('seed changed');
    const template = tickets.builds[0];
    if (!template) throw new Error('seed changed');
    for (let i = 0; i < 60; i += 1) tickets.builds.push({ ...template, id: `x-${i}`, uploadedDate: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z` });
    expect((await store.getReleaseContext(APP.tickets)).builds).toHaveLength(50);
  });
});
