import { beforeEach, describe, expect, it } from 'vitest';
import { GuardError } from '@/lib/actions/result';
import type { Actor } from '@/lib/domain/types';
import {
  cancelAppleReview,
  getAppleWizard,
  releaseAppleVersion,
  saveAppleDraft,
  sendAppleBuildToReview,
  setApplePhasedState,
  submitAppleReview,
} from '@/lib/services/apple-release';
import { getDashboard } from '@/lib/services/queries';
import { StoreError } from '@/lib/stores/errors';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { injectFault } from '@/lib/stores/mock/world';
import { insertAdmin, insertMember } from '@/test/actors';
import {
  type Flow,
  type LinkedProduct,
  advanceReviews,
  auditSince,
  connectAccounts,
  entriesOf,
  linkProduct,
  startFlow,
  storeCalls,
} from './support';

// Flow 4 (testing.md §5): the full Apple release walk on Acme Tickets (3.3.1 draft over a live 3.2.0).
let flow: Flow;
let member: Actor;
let tickets: LinkedProduct;
let setupRows: number;

beforeEach(async () => {
  flow = startFlow();
  const admin = insertAdmin(flow.database);
  member = insertMember(flow.database);
  tickets = await linkProduct(admin, await connectAccounts(admin), 'Tickets', { apple: FIXTURE_IDS.apple.tickets });
  setupRows = auditSince(flow.database, 0).length;
});

const id = () => tickets.apple?.id ?? '';
const productionRow = () =>
  getDashboard(flow.clock.now())
    .find((r) => r.name === 'Tickets')
    ?.apple?.channels.find((c) => c.key === 'apple:production');
const stage = async () => (await getAppleWizard(id())).pending;

describe('flow 4: Apple release', () => {
  it('draft → submit → cancel → settling → draft → submit → approve → release (C2) → phased pause / resume / complete', async () => {
    const draft = await saveAppleDraft(member, id(), {
      versionString: '3.3.1',
      releaseType: 'MANUAL',
      buildId: 'b-t-420',
      whatsNew: 'Faster checkout',
      phased: true,
    });
    expect(draft.steps).toEqual(expect.arrayContaining(['setWhatsNew', 'enablePhasedRelease']));

    const first = await submitAppleReview(member, id(), 'asv-t-331');
    expect(await stage()).toBe('in_review');

    await cancelAppleReview(member, id(), first.submissionId);
    expect(await stage()).toBe('settling');
    // submit while the cancel settles: refused before any store call
    const submitsBefore = storeCalls(flow.world, 'apple', 'submitForReview');
    await expect(submitAppleReview(member, id(), 'asv-t-331')).rejects.toBeInstanceOf(GuardError);
    expect(storeCalls(flow.world, 'apple', 'submitForReview')).toBe(submitsBefore);

    advanceReviews(flow, 1);
    expect(await stage()).toBe('draft');
    const second = await submitAppleReview(member, id(), 'asv-t-331');
    expect(second.reused).toBe(false);
    // the production row keeps showing the 3.2.0 phased rollout (row rule 1, §3.1); the pending version is an entry
    expect(productionRow()).toMatchObject({ current: { version: '3.1.4' }, next: { version: '3.2.0', state: 'rolling_out' } });
    expect(entriesOf(flow.database, id(), 'pending_review').map((e) => e.version)).toEqual(['3.3.1']);

    advanceReviews(flow, 2); // in review, then approved (MANUAL release)
    expect(await stage()).toBe('awaiting_release');

    // C2: the typed version string must match the fresh version
    await expect(releaseAppleVersion(member, id(), 'asv-t-331', '3.3')).rejects.toBeInstanceOf(GuardError);
    expect(storeCalls(flow.world, 'apple', 'releaseVersion')).toBe(0);
    await releaseAppleVersion(member, id(), 'asv-t-331', '3.3.1');
    expect(await stage()).toBe('releasing');

    advanceReviews(flow, 1);
    const live = await getAppleWizard(id());
    expect(live).toMatchObject({ pending: 'none', rollout: 'ACTIVE', live: { versionString: '3.3.1', phased: { state: 'ACTIVE' } } });
    const phasedId = live.live?.phased?.id ?? '';

    await setApplePhasedState(member, id(), phasedId, 'PAUSED');
    expect((await getAppleWizard(id())).rollout).toBe('PAUSED');
    await setApplePhasedState(member, id(), phasedId, 'ACTIVE');
    await setApplePhasedState(member, id(), phasedId, 'COMPLETE', '3.3.1');
    expect((await getAppleWizard(id())).rollout).toBe('COMPLETE');

    expect(productionRow()).toMatchObject({ state: 'available', current: { version: '3.3.1', state: 'available' }, next: null });

    // one audit row per step: ok for every action, error/guard for the two refusals
    const rows = auditSince(flow.database, setupRows).map((r) => [
      r.action,
      r.outcome,
      r.errorKind,
      (r.params as { op?: string }).op ?? null,
    ]);
    expect(rows).toEqual([
      ['apple.release.draft_save', 'ok', null, null],
      ['apple.release.submit', 'ok', null, null],
      ['apple.release.cancel_review', 'ok', null, null],
      ['apple.release.submit', 'error', 'guard', null],
      ['apple.release.submit', 'ok', null, null],
      ['apple.release.release', 'error', 'guard', null],
      ['apple.release.release', 'ok', null, null],
      ['apple.release.phased_set', 'ok', null, 'PAUSED'],
      ['apple.release.phased_set', 'ok', null, 'ACTIVE'],
      ['apple.release.phased_set', 'ok', null, 'COMPLETE'],
    ]);
    expect(auditSince(flow.database, setupRows).every((r) => r.userId === member.id && r.finishedAt !== null)).toBe(true);
  });

  it('one-step send: creates the version, attaches the build, submits, one ok audit row', async () => {
    const app = flow.world.apple[FIXTURE_IDS.apple.tickets];
    // no version in preparation: the send creates one in the train of the picked build
    if (app) app.versions = app.versions.filter((v) => v.id !== 'asv-t-331');
    const build = app?.builds.find((b) => b.id === 'b-t-420');
    if (app && build) app.builds.push({ ...build, id: 'b-t-431', number: '431', marketingVersion: '3.4.0' });

    const r = await sendAppleBuildToReview(member, id(), { buildId: 'b-t-431', releaseType: 'MANUAL', phased: false });
    expect(r.reused).toBe(false);
    expect(r.steps).toEqual(['Create version 3.4.0 with build 431', 'Submit for review']);
    expect(await stage()).toBe('in_review');
    expect(app?.versions.find((v) => v.id === r.versionId)).toMatchObject({ versionString: '3.4.0', build: { id: 'b-t-431' } });
    expect(entriesOf(flow.database, id(), 'pending_review').map((e) => e.version)).toEqual(['3.4.0']);

    const rows = auditSince(flow.database, setupRows);
    expect(rows).toMatchObject([
      { action: 'apple.release.send', outcome: 'ok', userId: member.id, target: 'Tickets · App Store ← 3.4.0 (431)' },
    ]);
    expect(rows[0]?.progress).toMatchObject({ versionId: r.versionId, submissionId: r.submissionId });
  });

  it('one-step send: a fault after createVersion is resumed by the second call with the remaining steps only', async () => {
    const app = flow.world.apple[FIXTURE_IDS.apple.tickets];
    if (app) app.versions = app.versions.filter((v) => v.id !== 'asv-t-331');
    const build = app?.builds.find((b) => b.id === 'b-t-420');
    if (app && build) app.builds.push({ ...build, id: 'b-t-431', number: '431', marketingVersion: '3.4.0' });
    const input = { buildId: 'b-t-431', releaseType: 'MANUAL' as const, phased: true };

    injectFault(flow.world, { op: 'enablePhasedRelease', kind: 'transient' });
    await expect(sendAppleBuildToReview(member, id(), input)).rejects.toBeInstanceOf(StoreError);
    const failed = auditSince(flow.database, setupRows);
    expect(failed).toMatchObject([{ action: 'apple.release.send', outcome: 'error', errorKind: 'transient' }]);
    expect(failed[0]?.progress).toMatchObject({ planned: ['createVersion', 'enablePhasedRelease'], done: ['createVersion'] });
    expect(storeCalls(flow.world, 'apple', 'submitForReview')).toBe(0);
    expect(await stage()).toBe('draft');

    const resumed = await sendAppleBuildToReview(member, id(), input);
    expect(resumed.steps).toEqual(['Enable the phased release', 'Submit for review']);
    expect(storeCalls(flow.world, 'apple', 'createVersion')).toBe(1);
    expect(await stage()).toBe('in_review');
    expect(auditSince(flow.database, setupRows).map((r) => [r.action, r.outcome])).toEqual([
      ['apple.release.send', 'error'],
      ['apple.release.send', 'ok'],
    ]);
  });
});
