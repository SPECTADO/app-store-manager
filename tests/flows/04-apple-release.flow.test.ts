import { beforeEach, describe, expect, it } from 'vitest';
import { GuardError } from '@/lib/actions/result';
import type { Actor } from '@/lib/domain/types';
import {
  cancelAppleReview,
  getAppleWizard,
  releaseAppleVersion,
  saveAppleDraft,
  setApplePhasedState,
  submitAppleReview,
} from '@/lib/services/apple-release';
import { getDashboard } from '@/lib/services/queries';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { insertAdmin, insertMember } from '@/test/actors';
import {
  type Flow,
  type LinkedProduct,
  advanceReviews,
  auditSince,
  connectAccounts,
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
    expect(getDashboard(flow.clock.now()).find((r) => r.name === 'Tickets')?.apple?.pendingReview.map((e) => e.version)).toEqual([
      '3.3.1',
    ]);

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

    const cell = getDashboard(flow.clock.now()).find((r) => r.name === 'Tickets')?.apple;
    expect(cell?.live.map((e) => [e.version, e.liveRole])).toEqual([['3.3.1', 'current']]);
    expect(cell?.pendingReview).toEqual([]);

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
});
