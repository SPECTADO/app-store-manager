import { beforeEach, describe, expect, it } from 'vitest';
import type { Actor } from '@/lib/domain/types';
import {
  getAppleWizard,
  removeAppleSubmissionItem,
  resubmitAppleReview,
  saveAppleDraft,
  sendAppleBuildToReview,
  submitAppleReview,
} from '@/lib/services/apple-release';
import { getDashboard } from '@/lib/services/queries';
import { isStoreError } from '@/lib/stores/errors';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { injectFault } from '@/lib/stores/mock/world';
import { refreshApp } from '@/lib/sync/sync-app';
import { insertAdmin, insertMember } from '@/test/actors';
import {
  type Accounts,
  type Flow,
  advanceReviews,
  auditSince,
  connectAccounts,
  linkProduct,
  startFlow,
  storeCalls,
} from './support';

// Flow 5 (testing.md §5): Apple recovery paths. Every state lives in the store; the wizard resumes from it.
let flow: Flow;
let admin: Actor;
let member: Actor;
let accounts: Accounts;

beforeEach(async () => {
  flow = startFlow();
  admin = insertAdmin(flow.database);
  member = insertMember(flow.database);
  accounts = await connectAccounts(admin);
});

async function link(name: string, appId: string): Promise<{ id: string; since: number }> {
  const p = await linkProduct(admin, accounts, name, { apple: appId });
  return { id: p.apple?.id ?? '', since: auditSince(flow.database, 0).length };
}

describe('flow 5: Apple recovery', () => {
  it('a submit that failed after the item was created resumes from ready_for_review and reuses the draft submission', async () => {
    const { id, since } = await link('Tickets', FIXTURE_IDS.apple.tickets);
    injectFault(flow.world, { op: 'submitForReview.submit', kind: 'transient' });

    const failure = await submitAppleReview(member, id, 'asv-t-331').catch((e: unknown) => e);
    expect(isStoreError(failure) && failure.kind).toBe('transient');
    const failedRow = auditSince(flow.database, since)[0];
    expect(failedRow).toMatchObject({ action: 'apple.release.submit', outcome: 'error', errorKind: 'transient' });
    const { submissionId } = failedRow?.progress as { submissionId: string };
    expect(failedRow?.progress).toMatchObject({ itemCreated: true });

    const view = await getAppleWizard(id);
    expect(view.pending).toBe('ready_for_review');
    expect(view.allowed).toContain('submitForReview');

    expect(await submitAppleReview(member, id, 'asv-t-331')).toEqual({ submissionId, reused: true });
    expect((await getAppleWizard(id)).pending).toBe('in_review');
    expect(auditSince(flow.database, since).map((r) => r.outcome)).toEqual(['error', 'ok']);
  });

  it('[reject] → unresolved → fix the notes → resolve & resubmit → approved', async () => {
    const { id, since } = await link('Tickets', FIXTURE_IDS.apple.tickets);
    const draft = { versionString: '3.3.1', releaseType: 'MANUAL' as const, buildId: 'b-t-420', phased: false };
    await saveAppleDraft(member, id, { ...draft, whatsNew: 'Bug fixes [reject]' });
    const { submissionId } = await submitAppleReview(member, id, 'asv-t-331');
    advanceReviews(flow, 2);

    const rejected = await getAppleWizard(id);
    expect(rejected.pending).toBe('unresolved');
    expect(rejected.allowed).toEqual(expect.arrayContaining(['saveDraft', 'resolveAndResubmit', 'removeSubmissionItem', 'cancelReview']));
    await refreshApp(id, 'schedule'); // the wizard reads fresh; the dashboard shows the next synced snapshot
    expect(getDashboard(flow.clock.now()).find((r) => r.name === 'Tickets')?.apple?.rejected).toHaveLength(1);

    expect((await saveAppleDraft(member, id, { ...draft, whatsNew: 'Bug fixes' })).steps).toEqual(['setWhatsNew']);
    const resubmitted = await resubmitAppleReview(member, id, submissionId);
    expect(resubmitted.resolvedItemIds).toHaveLength(1);
    expect((await getAppleWizard(id)).pending).toBe('in_review');
    advanceReviews(flow, 2);
    expect((await getAppleWizard(id)).pending).toBe('awaiting_release');

    expect(auditSince(flow.database, since).map((r) => [r.action, r.outcome])).toEqual([
      ['apple.release.draft_save', 'ok'],
      ['apple.release.submit', 'ok'],
      ['apple.release.draft_save', 'ok'],
      ['apple.release.resubmit', 'ok'],
    ]);
  });

  it('ACCEPTED fixture (Acme Promo): the accepted item stays, the rejected one is removed → awaiting_release', async () => {
    const { id, since } = await link('Promo', FIXTURE_IDS.apple.promo);
    expect((await getAppleWizard(id)).pending).toBe('unresolved');

    await expect(removeAppleSubmissionItem(member, id, 'rs-p-1', 'rsi-p-1')).rejects.toThrow();
    expect(storeCalls(flow.world, 'apple', 'removeSubmissionItem')).toBe(0);
    await removeAppleSubmissionItem(member, id, 'rs-p-1', 'rsi-p-2');

    const view = await getAppleWizard(id);
    expect(view).toMatchObject({ pending: 'awaiting_release', version: { versionString: '1.2.0' } });
    expect(view.allowed).toContain('releaseVersion');
    expect(auditSince(flow.database, since).map((r) => [r.action, r.outcome, r.errorKind])).toEqual([
      ['apple.release.item_remove', 'error', 'guard'],
      ['apple.release.item_remove', 'ok', null],
    ]);
  });

  it('one-step send: a failed submit keeps the draft-step record; the second call reuses the draft submission', async () => {
    const { id, since } = await link('Tickets', FIXTURE_IDS.apple.tickets);
    const input = { buildId: 'b-t-420', releaseType: 'MANUAL' as const, phased: false };
    injectFault(flow.world, { op: 'submitForReview.submit', kind: 'transient' });

    const failure = await sendAppleBuildToReview(member, id, input).catch((e: unknown) => e);
    expect(isStoreError(failure) && failure.kind).toBe('transient');
    const failedRow = auditSince(flow.database, since)[0];
    expect(failedRow).toMatchObject({ action: 'apple.release.send', outcome: 'error', errorKind: 'transient' });
    expect(failedRow?.progress).toMatchObject({ failedStep: 'submit', submit: { itemCreated: true } });
    const { submissionId } = failedRow?.progress as { submissionId: string };

    expect((await getAppleWizard(id)).pending).toBe('ready_for_review');
    expect(await sendAppleBuildToReview(member, id, input)).toMatchObject({ submissionId, reused: true, steps: ['Submit for review'] });
    expect((await getAppleWizard(id)).pending).toBe('in_review');
    expect(auditSince(flow.database, since).map((r) => [r.action, r.outcome])).toEqual([
      ['apple.release.send', 'error'],
      ['apple.release.send', 'ok'],
    ]);
  });
});
