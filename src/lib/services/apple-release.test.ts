import { asc, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { auditLog, products, snapshots, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAppRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';
import { StoreError } from '@/lib/stores/errors';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS, type MockWorld, seedFixture } from '@/lib/stores/mock/fixture';
import { createMockWorld, injectFault } from '@/lib/stores/mock/world';
import { insertMember } from '@/test/actors';
import { aBuild, aVersion } from '@/test/builders';
import { createTestDb } from '@/test/db';
import { type FakeClock, createFakeClock } from '@/test/fake-clock';
import {
  buildAppleWizardView,
  cancelAppleReview,
  findAppleReleaseApp,
  getAppleWizard,
  nextPatch,
  releaseAppleVersion,
  removeAppleSubmissionItem,
  resubmitAppleReview,
  saveAppleDraft,
  setApplePhasedArmed,
  setApplePhasedState,
  submitAppleReview,
  suggestVersionString,
} from './apple-release';
import { deriveAppleStage } from '@/lib/domain/release-stage';

let database: AppDb;
let actor: Actor;
let clock: FakeClock;
let world: MockWorld;

/** Account (mock credentials, encrypted like production) + product + linked store app. */
function addApp(store: 'apple' | 'google', ref: string, name: string): StoreAppRow {
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  database
    .insert(storeAccounts)
    .values({
      id,
      store,
      label: `${store} ${name}`,
      keyIdentity: `${store === 'apple' ? creds.apple.keyId : creds.google.clientEmail}-${id.slice(0, 8)}`, // unique per account
      issuerId: store === 'apple' ? creds.apple.issuerId : null,
      secretEnc: encryptSecret(
        store === 'apple' ? JSON.stringify({ p8: creds.apple.p8 }) : creds.google.serviceAccountJson,
        accountSecretAad(id),
      ),
      secretUpdatedAt: new Date(),
    })
    .run();
  const product = database.insert(products).values({ name }).returning().get();
  return database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: id, store, storeRef: ref, name })
    .returning()
    .get();
}

const audit = () => database.select().from(auditLog).orderBy(asc(auditLog.id)).all();
const lastAudit = () => audit().at(-1);
const calls = (op: string) => world.calls.filter((c) => c.store === 'apple' && c.op === op).length;
/** Moves the mock clock by n review delays (MOCK_REVIEW_SECONDS=1 in tests). */
const advance = (delays: number) => clock.advance(delays * world.reviewDelayMs);

beforeEach(() => {
  database = createTestDb();
  clock = createFakeClock();
  world = createMockWorld(seedFixture(), { clock: clock.now });
  actor = insertMember(database);
});

describe('wizard view (fresh release context)', () => {
  it('Acme Tickets: draft with a build, live phased ACTIVE, whatsNew copied to both locales', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    const v = await getAppleWizard(app.id);
    expect(v).toMatchObject({
      pending: 'draft',
      rollout: 'ACTIVE',
      appId: FIXTURE_IDS.apple.tickets,
      consoleUrl: `https://appstoreconnect.apple.com/apps/${FIXTURE_IDS.apple.tickets}`,
      version: { id: 'asv-t-331', versionString: '3.3.1', build: { id: 'b-t-420' } },
      live: { id: 'asv-t-320', phased: { state: 'ACTIVE', day: 3 } },
      locales: ['en-US', 'cs'],
      whatsNewEnabled: true,
      draft: { versionString: '3.3.1', releaseType: 'MANUAL', buildId: 'b-t-420', whatsNew: '', phased: false },
    });
    expect(v.allowed).toEqual(['saveDraft', 'submitForReview', 'pausePhased', 'completePhased']);
    expect(v.builds.map((b) => b.label)).toEqual(['3.3.1 (420)', '3.3.0 (415)', '3.2.0 (400)']);
  });

  it('Acme Kiosk: first version, no build yet → whatsNew disabled and no submit', async () => {
    const v = await getAppleWizard(addApp('apple', FIXTURE_IDS.apple.kiosk, 'Kiosk').id);
    expect(v).toMatchObject({ pending: 'draft', whatsNewEnabled: false, draft: { buildId: 'b-k-1' } });
    expect(v.allowed).toEqual(['saveDraft']);
  });

  it('Acme Scanner: awaiting_release with phased armed → release or disarm', async () => {
    const v = await getAppleWizard(addApp('apple', FIXTURE_IDS.apple.scanner, 'Scanner').id);
    expect(v.pending).toBe('awaiting_release');
    expect(v.allowed).toEqual(['releaseVersion', 'disablePhased']);
  });

  it('Acme Wallet / Promo: unresolved panels with per-item state and removability', async () => {
    const wallet = await getAppleWizard(addApp('apple', FIXTURE_IDS.apple.wallet, 'Wallet').id);
    expect(wallet.pending).toBe('unresolved');
    expect(wallet.submission?.items).toEqual([
      { id: 'rsi-w-1', state: 'REJECTED', versionId: 'asv-w-200', label: 'Version 2.0.0', removable: true },
    ]);
    const promo = await getAppleWizard(addApp('apple', FIXTURE_IDS.apple.promo, 'Promo').id);
    expect(promo.pending).toBe('unresolved');
    expect(promo.allowed).toEqual(['saveDraft', 'resolveAndResubmit', 'removeSubmissionItem', 'cancelReview']);
    expect(promo.submission?.items.map((i) => [i.id, i.state, i.removable])).toEqual([
      ['rsi-p-1', 'ACCEPTED', false],
      ['rsi-p-2', 'REJECTED', true],
    ]);
    expect(promo.submission?.items[1]?.label).toBe('Other item (e.g. an in-app event)');
  });

  it('refuses a Google app and an unknown app', async () => {
    const g = addApp('google', FIXTURE_IDS.google.tickets, 'G');
    await expect(getAppleWizard(g.id)).rejects.toBeInstanceOf(GuardError);
    await expect(getAppleWizard('nope')).rejects.toBeInstanceOf(GuardError);
  });

  it('findAppleReleaseApp: product with / without an Apple app, unknown product', () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    expect(findAppleReleaseApp(app.productId)?.app?.id).toBe(app.id);
    const g = addApp('google', FIXTURE_IDS.google.tickets, 'G only');
    expect(findAppleReleaseApp(g.productId)).toMatchObject({ app: null, product: { name: 'G only' } });
    expect(findAppleReleaseApp('missing')).toBeNull();
  });
});

describe('version string suggestion', () => {
  it('nextPatch', () => {
    expect(nextPatch('3.2.0')).toBe('3.2.1');
    expect(nextPatch('4')).toBe('4.0.1');
    expect(nextPatch('1.2')).toBe('1.2.1');
    expect(nextPatch('beta')).toBe('beta');
  });

  it('editable version, else the newest unused build marketing version, else next patch of live', () => {
    const live = aVersion({ id: 'v1', versionString: '2.0.0', state: 'READY_FOR_DISTRIBUTION' });
    const ctx = (builds = [aBuild({ id: 'b1', marketingVersion: '2.1.0', audience: 'APP_STORE_ELIGIBLE' })]) => ({
      versions: [live],
      submissions: [],
      localizations: [],
      builds,
      hasLiveHistory: true,
    });
    const c1 = ctx();
    expect(suggestVersionString(c1, deriveAppleStage(c1))).toBe('2.1.0');
    const c2 = ctx([aBuild({ id: 'b2', marketingVersion: '2.0.0', audience: 'APP_STORE_ELIGIBLE' })]);
    expect(suggestVersionString(c2, deriveAppleStage(c2))).toBe('2.0.1');
    const view = buildAppleWizardView(c1, { storeAppId: 's', productId: 'p', productName: 'P', appName: 'A', appId: '1' });
    expect(view).toMatchObject({ pending: 'none', allowed: ['saveDraft'], draft: { versionString: '2.1.0', buildId: 'b1' } });
  });
});

describe('saveDraft', () => {
  it('executes only the planner diffs; a re-run with the same input does nothing', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    const input = { versionString: '3.3.1', releaseType: 'MANUAL' as const, buildId: 'b-t-420', whatsNew: 'Bug fixes', phased: true };
    const first = await saveAppleDraft(actor, app.id, input);
    expect(first).toEqual({ versionId: 'asv-t-331', steps: ['setWhatsNew', 'enablePhasedRelease'], whatsNewSkipped: false, locales: ['en-US', 'cs'] });
    expect(world.apple[FIXTURE_IDS.apple.tickets]?.localizations['asv-t-331']?.map((l) => l.whatsNew)).toEqual(['Bug fixes', 'Bug fixes']);
    expect(lastAudit()).toMatchObject({
      action: 'apple.release.draft_save',
      outcome: 'ok',
      params: { versionId: 'asv-t-331', versionString: '3.3.1', steps: ['setWhatsNew', 'enablePhasedRelease'], phased: true },
      progress: { planned: ['setWhatsNew', 'enablePhasedRelease'], done: ['setWhatsNew', 'enablePhasedRelease'] },
    });
    const again = await saveAppleDraft(actor, app.id, input);
    expect(again.steps).toEqual([]);
    expect(calls('setWhatsNew')).toBe(1);
  });

  it('is re-runnable after a partial failure: the second run executes only the remaining steps', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    const input = { versionString: '3.4.0', releaseType: 'AFTER_APPROVAL' as const, buildId: 'b-t-415', whatsNew: 'New', phased: true };
    injectFault(world, { op: 'setWhatsNew.locale', kind: 'transient' });
    await expect(saveAppleDraft(actor, app.id, input)).rejects.toBeInstanceOf(StoreError);
    expect(lastAudit()).toMatchObject({
      outcome: 'error',
      errorKind: 'transient',
      progress: { planned: ['updateVersion', 'setVersionBuild', 'setWhatsNew', 'enablePhasedRelease'], done: ['updateVersion', 'setVersionBuild'], failedStep: 'setWhatsNew' },
    });
    const rerun = await saveAppleDraft(actor, app.id, input);
    expect(rerun.steps).toEqual(['setWhatsNew', 'enablePhasedRelease']);
    expect(calls('updateVersion')).toBe(1);
    const v = await getAppleWizard(app.id);
    expect(v.version).toMatchObject({ versionString: '3.4.0', releaseType: 'AFTER_APPROVAL', build: { id: 'b-t-415' }, phased: { state: 'INACTIVE' } });
  });

  it('first version: whatsNew is skipped, not sent', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.kiosk, 'Kiosk');
    const r = await saveAppleDraft(actor, app.id, { versionString: '1.0.0', releaseType: 'MANUAL', buildId: 'b-k-1', whatsNew: 'Hello', phased: false });
    expect(r).toMatchObject({ steps: ['setVersionBuild'], whatsNewSkipped: true });
    expect(calls('setWhatsNew')).toBe(0);
  });

  it('refuses a build that is not App Store eligible and a non-editable stage (audited as guard, no write)', async () => {
    const tickets = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    await expect(
      saveAppleDraft(actor, tickets.id, { versionString: '3.3.1', releaseType: 'MANUAL', buildId: 'nope', phased: false }),
    ).rejects.toThrow('not an App Store eligible build');
    const scanner = addApp('apple', FIXTURE_IDS.apple.scanner, 'Scanner');
    await expect(saveAppleDraft(actor, scanner.id, { versionString: '1.9.0', releaseType: 'MANUAL', phased: false })).rejects.toBeInstanceOf(GuardError);
    expect(audit().map((r) => [r.outcome, r.errorKind])).toEqual([
      ['error', 'guard'],
      ['error', 'guard'],
    ]);
    expect(calls('updateVersion') + calls('setVersionBuild') + calls('createVersion')).toBe(0);
  });
});

describe('mock walk: save → submit → approve → release → phased pause / resume / complete', () => {
  it('completes on Acme Tickets with one ok audit row per step and the C2 token checked', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    await saveAppleDraft(actor, app.id, { versionString: '3.3.1', releaseType: 'MANUAL', buildId: 'b-t-420', whatsNew: 'Fixes', phased: true });

    const sub = await submitAppleReview(actor, app.id, 'asv-t-331');
    expect(sub.reused).toBe(false);
    expect(lastAudit()).toMatchObject({
      action: 'apple.release.submit',
      outcome: 'ok',
      params: { versionId: 'asv-t-331', versionString: '3.3.1', buildId: 'b-t-420' },
      progress: { submissionId: sub.submissionId, itemCreated: true },
    });
    expect((await getAppleWizard(app.id)).pending).toBe('in_review');

    advance(2); // IN_REVIEW, then approved (MANUAL → PENDING_DEVELOPER_RELEASE)
    expect((await getAppleWizard(app.id)).pending).toBe('awaiting_release');

    await expect(releaseAppleVersion(actor, app.id, 'asv-t-331', '3.3.0')).rejects.toThrow('Type "3.3.1" exactly');
    expect(lastAudit()).toMatchObject({ action: 'apple.release.release', outcome: 'error', errorKind: 'guard' });
    expect(calls('releaseVersion')).toBe(0);
    await releaseAppleVersion(actor, app.id, 'asv-t-331', '3.3.1');
    expect(lastAudit()).toMatchObject({ outcome: 'ok', params: { versionId: 'asv-t-331', versionString: '3.3.1' } });
    expect((await getAppleWizard(app.id)).pending).toBe('releasing');

    advance(1);
    let v = await getAppleWizard(app.id);
    expect(v).toMatchObject({ pending: 'none', rollout: 'ACTIVE', live: { versionString: '3.3.1', phased: { state: 'ACTIVE', day: 1 } } });
    const phasedId = v.live?.phased?.id ?? '';

    await setApplePhasedState(actor, app.id, phasedId, 'PAUSED');
    expect((await getAppleWizard(app.id)).rollout).toBe('PAUSED');
    await expect(setApplePhasedState(actor, app.id, phasedId, 'PAUSED')).rejects.toBeInstanceOf(GuardError);
    await setApplePhasedState(actor, app.id, phasedId, 'ACTIVE');
    await expect(setApplePhasedState(actor, app.id, phasedId, 'COMPLETE', 'nope')).rejects.toBeInstanceOf(GuardError);
    await setApplePhasedState(actor, app.id, phasedId, 'COMPLETE', '3.3.1');
    v = await getAppleWizard(app.id);
    expect(v.rollout).toBe('COMPLETE');
    expect(v.allowed).toEqual(['saveDraft']);

    const ok = audit().filter((r) => r.outcome === 'ok').map((r) => [r.action, (r.params as { op?: string }).op ?? null]);
    expect(ok).toEqual([
      ['apple.release.draft_save', null],
      ['apple.release.submit', null],
      ['apple.release.release', null],
      ['apple.release.phased_set', 'PAUSED'],
      ['apple.release.phased_set', 'ACTIVE'],
      ['apple.release.phased_set', 'COMPLETE'],
    ]);
    expect(audit().filter((r) => r.outcome === 'error').every((r) => r.errorKind === 'guard')).toBe(true);
    // every action refreshed the snapshot right away
    const snap = database.select().from(snapshots).where(eq(snapshots.storeAppId, app.id)).get();
    expect(snap?.data?.entries.some((e) => e.bucket === 'live' && e.version === '3.3.1')).toBe(true);
  });

  it('after going live a new version is created; a failed phased step re-runs alone', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.scanner, 'Scanner');
    await releaseAppleVersion(actor, app.id, 'asv-s-190', '1.9.0');
    advance(1);
    expect((await getAppleWizard(app.id)).pending).toBe('none');
    injectFault(world, { op: 'enablePhasedRelease', kind: 'transient' });
    const input = { versionString: '1.9.1', releaseType: 'MANUAL' as const, whatsNew: 'More', phased: true };
    await expect(saveAppleDraft(actor, app.id, input)).rejects.toBeInstanceOf(StoreError);
    expect(lastAudit()?.progress).toMatchObject({ done: ['createVersion', 'setWhatsNew'], failedStep: 'enablePhasedRelease' });
    const rerun = await saveAppleDraft(actor, app.id, input);
    expect(rerun.steps).toEqual(['enablePhasedRelease']);
    expect(calls('createVersion')).toBe(1);
  });
});

describe('submit recovery, cancel and settling', () => {
  it('a submit that failed after the item was created leaves ready_for_review; the retry reuses the draft submission', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    injectFault(world, { op: 'submitForReview.submit', kind: 'transient' });
    await expect(submitAppleReview(actor, app.id, 'asv-t-331')).rejects.toBeInstanceOf(StoreError);
    const failed = lastAudit();
    expect(failed).toMatchObject({ outcome: 'error', errorKind: 'transient', progress: { itemCreated: true } });
    const view = await getAppleWizard(app.id);
    expect(view.pending).toBe('ready_for_review');
    expect(view.allowed).toContain('submitForReview');
    const retry = await submitAppleReview(actor, app.id, 'asv-t-331');
    expect(retry).toEqual({ submissionId: (failed?.progress as { submissionId: string }).submissionId, reused: true });
    expect((await getAppleWizard(app.id)).pending).toBe('in_review');
  });

  it('cancel → settling (submit refused before any store call) → draft → submit again', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    const { submissionId } = await submitAppleReview(actor, app.id, 'asv-t-331');
    await expect(cancelAppleReview(actor, app.id, 'other')).rejects.toBeInstanceOf(GuardError);
    await cancelAppleReview(actor, app.id, submissionId);
    let v = await getAppleWizard(app.id);
    expect(v.pending).toBe('settling');
    expect(v.allowed).not.toContain('submitForReview');
    await expect(submitAppleReview(actor, app.id, 'asv-t-331')).rejects.toThrow('still cancelling or completing');
    expect(calls('submitForReview')).toBe(1);
    expect(lastAudit()).toMatchObject({ action: 'apple.release.submit', outcome: 'error', errorKind: 'guard' });

    advance(1);
    v = await getAppleWizard(app.id);
    expect(v.pending).toBe('draft');
    expect((await submitAppleReview(actor, app.id, 'asv-t-331')).reused).toBe(false);
  });

  it('a release in the wrong stage is refused before any store call', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    await expect(releaseAppleVersion(actor, app.id, 'asv-t-331', '3.3.1')).rejects.toBeInstanceOf(GuardError);
    expect(calls('releaseVersion')).toBe(0);
    expect(lastAudit()).toMatchObject({ outcome: 'error', errorKind: 'guard', storeAppId: app.id });
  });
});

describe('unresolved submissions', () => {
  it('[reject] → unresolved → edit the version → resolve & resubmit → approved', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    await saveAppleDraft(actor, app.id, { versionString: '3.3.1', releaseType: 'MANUAL', buildId: 'b-t-420', whatsNew: 'Fixes [reject]', phased: false });
    const { submissionId } = await submitAppleReview(actor, app.id, 'asv-t-331');
    advance(2);
    let v = await getAppleWizard(app.id);
    expect(v.pending).toBe('unresolved');
    expect(v.submission?.items[0]).toMatchObject({ state: 'REJECTED', removable: true });

    const edit = await saveAppleDraft(actor, app.id, { versionString: '3.3.1', releaseType: 'MANUAL', buildId: 'b-t-420', whatsNew: 'Fixes', phased: false });
    expect(edit.steps).toEqual(['setWhatsNew']);
    const r = await resubmitAppleReview(actor, app.id, submissionId);
    expect(r.resolvedItemIds).toHaveLength(1);
    expect(lastAudit()).toMatchObject({ action: 'apple.release.resubmit', outcome: 'ok', progress: { submissionId } });
    expect((await getAppleWizard(app.id)).pending).toBe('in_review');
    advance(2);
    v = await getAppleWizard(app.id);
    expect(v.pending).toBe('awaiting_release');
  });

  it('Acme Wallet: resolve & resubmit the seeded rejection', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.wallet, 'Wallet');
    expect(await resubmitAppleReview(actor, app.id, 'rs-w-1')).toEqual({ resolvedItemIds: ['rsi-w-1'] });
    expect((await getAppleWizard(app.id)).pending).toBe('in_review');
  });

  it('Acme Promo (ACCEPTED): only the rejected item can be removed; removing it leads to awaiting_release', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.promo, 'Promo');
    await expect(removeAppleSubmissionItem(actor, app.id, 'rs-p-1', 'rsi-p-1')).rejects.toThrow('Only a rejected item');
    expect(calls('removeSubmissionItem')).toBe(0);
    await removeAppleSubmissionItem(actor, app.id, 'rs-p-1', 'rsi-p-2');
    expect(lastAudit()).toMatchObject({ action: 'apple.release.item_remove', outcome: 'ok', params: { itemId: 'rsi-p-2', itemType: 'other' } });
    const v = await getAppleWizard(app.id);
    expect(v.pending).toBe('awaiting_release');
    expect(v.version?.versionString).toBe('1.2.0');
  });
});

describe('phased release arming while awaiting release', () => {
  it('Acme Scanner: disarm (INACTIVE only), then arm again', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.scanner, 'Scanner');
    await expect(setApplePhasedArmed(actor, app.id, 'asv-s-190', true)).rejects.toBeInstanceOf(GuardError);
    await setApplePhasedArmed(actor, app.id, 'asv-s-190', false);
    let v = await getAppleWizard(app.id);
    expect(v.version?.phased).toBeNull();
    expect(v.allowed).toEqual(['releaseVersion', 'enablePhased']);
    await expect(setApplePhasedArmed(actor, app.id, 'stale', true)).rejects.toThrow('reload');
    await setApplePhasedArmed(actor, app.id, 'asv-s-190', true);
    v = await getAppleWizard(app.id);
    expect(v.version?.phased?.state).toBe('INACTIVE');
    expect(audit().filter((r) => r.outcome === 'ok').map((r) => (r.params as { op: string }).op)).toEqual(['disable', 'enable']);
  });
});
