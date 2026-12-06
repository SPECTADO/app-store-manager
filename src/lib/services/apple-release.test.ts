import { asc, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { auditLog, products, snapshots, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAppRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';
import { StoreError } from '@/lib/stores/errors';
import { createMockAppleStore } from '@/lib/stores/mock/apple';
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
  describeAppleSend,
  findAppleReleaseApp,
  getAppleProduction,
  getAppleWizard,
  nextPatch,
  releaseAppleVersion,
  removeAppleSubmissionItem,
  resubmitAppleReview,
  saveAppleDraft,
  sendAppleBuildToReview,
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
    expect(v.allowed).toEqual(['saveDraft', 'submitForReview', 'sendToReview', 'pausePhased', 'completePhased']);
    expect(v.builds.map((b) => b.label)).toEqual(['3.3.1 (420)', '3.3.0 (415)', '3.2.0 (400)']);
  });

  it('Acme Kiosk: first version, no build yet → whatsNew disabled and no submit', async () => {
    const v = await getAppleWizard(addApp('apple', FIXTURE_IDS.apple.kiosk, 'Kiosk').id);
    expect(v).toMatchObject({ pending: 'draft', whatsNewEnabled: false, draft: { buildId: 'b-k-1' } });
    expect(v.allowed).toEqual(['saveDraft', 'sendToReview']);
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
    expect(view).toMatchObject({ pending: 'none', allowed: ['saveDraft', 'sendToReview'], draft: { versionString: '2.1.0', buildId: 'b1' } });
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
    // Version train (design v2-rework §2.5): the replacement build is on the draft's own train, 3.3.1.
    const tickets = world.apple[FIXTURE_IDS.apple.tickets]!;
    tickets.builds.push({ ...tickets.builds.find((b) => b.id === 'b-t-420')!, id: 'b-t-421', number: '421' });
    const input = { versionString: '3.3.1', releaseType: 'AFTER_APPROVAL' as const, buildId: 'b-t-421', whatsNew: 'New', phased: true };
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
    expect(v.version).toMatchObject({ versionString: '3.3.1', releaseType: 'AFTER_APPROVAL', build: { id: 'b-t-421' }, phased: { state: 'INACTIVE' } });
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
    expect(v.allowed).toEqual(['saveDraft', 'sendToReview']);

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

// ── One-step send (design v2-rework §4.3) ───────────────────────────────────────────────────────────────────

const WRITE_OPS = ['createVersion', 'updateVersion', 'setVersionBuild', 'setWhatsNew', 'enablePhasedRelease', 'disablePhasedRelease', 'submitForReview'];
const writes = () => WRITE_OPS.reduce((n, op) => n + calls(op), 0);
const send = (over: Partial<Parameters<typeof sendAppleBuildToReview>[2]> = {}) => ({
  buildId: 'b-t-420',
  releaseType: 'MANUAL' as const,
  phased: false,
  ...over,
});
const sendRows = () => audit().filter((r) => r.action === 'apple.release.send');
const tickets = () => world.apple[FIXTURE_IDS.apple.tickets]!;

/** A VALID build of the given train, cloned from build 420 (the fixture's 430 is still processing). */
function addBuild(id: string, number: string, marketingVersion: string): void {
  tickets().builds.push({ ...tickets().builds.find((b) => b.id === 'b-t-420')!, id, number, marketingVersion, uploadedDate: '2025-10-11T08:00:00Z' });
}
/** The draft 3.3.1 without its build: it can then be renamed to the train of a new build. */
function detachDraftBuild(): void {
  tickets().versions.find((v) => v.id === 'asv-t-331')!.build = null;
}

describe('sendAppleBuildToReview', () => {
  it('Tickets: replaces the draft build within its train, sets What’s New and phased, submits: one audit row', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    addBuild('b-t-421', '421', '3.3.1');
    const r = await sendAppleBuildToReview(actor, app.id, send({ buildId: 'b-t-421', phased: true, whatsNew: 'Fixes' }));
    expect(r).toMatchObject({ versionId: 'asv-t-331', reused: false });
    expect(r.steps).toEqual(['Replace build 420 with 421', "Set What's New in every locale", 'Enable the phased release', 'Submit for review']);
    expect(audit()).toHaveLength(1);
    expect(lastAudit()).toMatchObject({
      action: 'apple.release.send',
      outcome: 'ok',
      target: 'Tickets · App Store ← 3.3.1 (421)',
      params: {
        versionId: 'asv-t-331',
        versionString: '3.3.1',
        buildId: 'b-t-421',
        buildNumber: '421',
        releaseType: 'MANUAL',
        phased: true,
        steps: ['setVersionBuild', 'setWhatsNew', 'enablePhasedRelease', 'submit'],
      },
      progress: { versionId: 'asv-t-331', submissionId: r.submissionId, reused: false },
    });
    expect(lastAudit()?.params).not.toHaveProperty('submissionId');
    expect(lastAudit()?.params).not.toHaveProperty('reused');
    expect((await getAppleWizard(app.id)).pending).toBe('in_review');
  });

  it('the draft already holds the build: only the submit is left', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    const r = await sendAppleBuildToReview(actor, app.id, send());
    expect(r.steps).toEqual(['Submit for review']);
    expect(lastAudit()?.params).toMatchObject({ versionString: '3.3.1', steps: ['submit'] });
  });

  it('renames a draft without a build to the build’s train and attaches the build', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    detachDraftBuild();
    addBuild('b-t-431', '431', '3.4.0');
    const r = await sendAppleBuildToReview(actor, app.id, send({ buildId: 'b-t-431' }));
    expect(r.steps).toEqual(['Rename version 3.3.1 to 3.4.0', 'Attach build 431', 'Submit for review']);
    expect(tickets().versions.find((v) => v.id === 'asv-t-331')).toMatchObject({ versionString: '3.4.0', build: { id: 'b-t-431' } });
  });

  it('creates a version when none is in preparation; params carry no versionId', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    addBuild('b-t-431', '431', '3.4.0');
    tickets().versions = tickets().versions.filter((v) => v.id !== 'asv-t-331');
    const r = await sendAppleBuildToReview(actor, app.id, send({ buildId: 'b-t-431' }));
    expect(r.steps).toEqual(['Create version 3.4.0 with build 431', 'Submit for review']);
    expect(lastAudit()?.params).not.toHaveProperty('versionId');
    expect(lastAudit()?.params).toMatchObject({ steps: ['createVersion', 'submit'] });
    expect(lastAudit()?.progress).toMatchObject({ versionId: r.versionId });
    expect(tickets().versions.find((v) => v.id === r.versionId)).toMatchObject({ versionString: '3.4.0', build: { id: 'b-t-431' } });
  });

  it('every predictable refusal comes before the first write (one guard audit row each)', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    tickets().builds.push({ ...tickets().builds.find((b) => b.id === 'b-t-420')!, id: 'b-t-nover', number: '999', marketingVersion: null });
    // ineligible builds and the version mismatch: 3.3.1 holds build 420 and cannot be renamed to 3.3.0
    for (const [buildId, text] of [
      ['nope', 'not found'],
      ['b-t-430', 'Still processing'],
      ['b-t-418', 'Internal-only build'],
      ['b-t-360', 'Expired'],
      ['b-t-400', 'Used by version 3.2.0'],
      ['b-t-nover', 'reports no version'],
      ['b-t-415', 'cannot be renamed to 3.3.0'],
    ] as const) {
      await expect(sendAppleBuildToReview(actor, app.id, send({ buildId }))).rejects.toThrow(text);
    }
    expect(writes()).toBe(0);

    // a version-holding submission in review for another version (submitRefusal)
    tickets().submissions.push({ id: 'rs-x', state: 'WAITING_FOR_REVIEW', versionId: 'asv-t-320', items: [{ id: 'rsi-x', state: 'WAITING_FOR_REVIEW', versionId: 'asv-t-320' }] });
    await expect(sendAppleBuildToReview(actor, app.id, send())).rejects.toThrow('Already in review');
    expect(writes()).toBe(0);
    tickets().submissions.pop();

    // a READY_FOR_REVIEW draft that holds the version and a non-version item (chooseDraft)
    tickets().submissions.push({
      id: 'rs-y',
      state: 'READY_FOR_REVIEW',
      versionId: 'asv-t-331',
      items: [
        { id: 'rsi-y1', state: 'READY_FOR_REVIEW', versionId: 'asv-t-331' },
        { id: 'rsi-y2', state: 'READY_FOR_REVIEW', versionId: null },
      ],
    });
    await expect(sendAppleBuildToReview(actor, app.id, send())).rejects.toThrow('not an app version');
    expect(writes()).toBe(0);

    expect(audit().map((r) => [r.action, r.outcome, r.errorKind])).toEqual(Array(9).fill(['apple.release.send', 'error', 'guard']));
  });

  it('refuses at a stage that cannot send (approved, unresolved) before any write', async () => {
    const scanner = addApp('apple', FIXTURE_IDS.apple.scanner, 'Scanner');
    await expect(sendAppleBuildToReview(actor, scanner.id, send({ buildId: 'x' }))).rejects.toThrow('is approved: release it first');
    const wallet = addApp('apple', FIXTURE_IDS.apple.wallet, 'Wallet');
    await expect(sendAppleBuildToReview(actor, wallet.id, send({ buildId: 'x' }))).rejects.toThrow('Resolve the rejected items first');
    expect(writes()).toBe(0);
    expect(audit().map((r) => r.errorKind)).toEqual(['guard', 'guard']);
  });

  it('refuses a Google app and an unknown app', async () => {
    const g = addApp('google', FIXTURE_IDS.google.tickets, 'G');
    await expect(sendAppleBuildToReview(actor, g.id, send())).rejects.toBeInstanceOf(GuardError);
    await expect(sendAppleBuildToReview(actor, 'nope', send())).rejects.toBeInstanceOf(GuardError);
    expect(writes()).toBe(0);
  });

  it('a submit fault keeps the draft-step record in the audit progress and marks failedStep submit; resume reuses the draft submission', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    detachDraftBuild();
    addBuild('b-t-431', '431', '3.4.0');
    const input = send({ buildId: 'b-t-431' });
    injectFault(world, { op: 'submitForReview.submit', kind: 'transient' });
    await expect(sendAppleBuildToReview(actor, app.id, input)).rejects.toBeInstanceOf(StoreError);
    const row = lastAudit();
    expect(row).toMatchObject({
      outcome: 'error',
      errorKind: 'transient',
      progress: {
        planned: ['updateVersion', 'setVersionBuild'],
        done: ['updateVersion', 'setVersionBuild'],
        versionId: 'asv-t-331',
        failedStep: 'submit',
        submit: { itemCreated: true },
      },
    });
    const submissionId = (row?.progress as { submissionId?: string }).submissionId;
    expect(submissionId).toEqual(expect.any(String));
    const retry = await sendAppleBuildToReview(actor, app.id, input);
    expect(retry).toMatchObject({ reused: true, submissionId, steps: ['Submit for review'] });
  });

  it.each([
    'updateVersion',
    'setVersionBuild',
    'setWhatsNew.locale',
    'enablePhasedRelease',
    'submitForReview.create',
    'submitForReview.addItem',
    'submitForReview.submit',
  ])('resumes after an injected fault in %s: the second call finishes with one submission', async (op) => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    detachDraftBuild();
    addBuild('b-t-431', '431', '3.4.0');
    const input = send({ buildId: 'b-t-431', phased: true, whatsNew: 'Fixes' });
    injectFault(world, { op, kind: 'transient' });
    await expect(sendAppleBuildToReview(actor, app.id, input)).rejects.toBeInstanceOf(StoreError);
    expect(lastAudit()).toMatchObject({ action: 'apple.release.send', outcome: 'error', errorKind: 'transient' });
    const rerun = await sendAppleBuildToReview(actor, app.id, input);
    expect(rerun.steps.at(-1)).toBe('Submit for review');
    expect(sendRows().map((r) => r.outcome)).toEqual(['error', 'ok']);
    expect(tickets().submissions.filter((s) => s.state === 'WAITING_FOR_REVIEW')).toHaveLength(1);
    expect(tickets().versions.find((v) => v.id === 'asv-t-331')).toMatchObject({
      versionString: '3.4.0',
      build: { id: 'b-t-431' },
      state: 'WAITING_FOR_REVIEW',
    });
    expect((await getAppleWizard(app.id)).pending).toBe('in_review');
  });
});

describe('describeAppleSend', () => {
  it('lists the steps without any write and throws GuardError on a refusal', async () => {
    const store = createMockAppleStore({ credentials: { keyId: 'MOCK000001' }, world });
    addBuild('b-t-421', '421', '3.3.1');
    const context = await store.getReleaseContext(FIXTURE_IDS.apple.tickets);
    expect(describeAppleSend(context, send())).toEqual(['Submit for review']);
    expect(describeAppleSend(context, send({ buildId: 'b-t-421', phased: true }))).toEqual([
      'Replace build 420 with 421',
      'Enable the phased release',
      'Submit for review',
    ]);
    expect(() => describeAppleSend(context, send({ buildId: 'b-t-400' }))).toThrow(GuardError);
    expect(writes()).toBe(0);
  });
});

describe('getAppleProduction', () => {
  it('Tickets: live state from the version slot, builds with reasons, the prepared note', async () => {
    const app = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
    addBuild('b-t-421', '421', '3.3.1');
    const v = await getAppleProduction(app.id);
    expect(v.live).toMatchObject({
      versionString: '3.2.0',
      state: 'rolling_out',
      build: { number: '400', processingState: 'VALID' },
      phased: { state: 'ACTIVE', day: 3 },
    });
    expect(v.live?.build?.uploadedDate).toEqual(expect.any(String));
    expect(v.sendRefusal).toBeNull();
    expect(v.prepared).toEqual({ versionString: '3.3.1', buildNumber: '420' });
    expect(v.send.buildId).toBe('b-t-420');
    const byId = Object.fromEntries(v.builds.map((b) => [b.id, b]));
    expect(byId['b-t-420']).toMatchObject({ ineligible: null, steps: ['Submit for review'] });
    expect(byId['b-t-421']).toMatchObject({ ineligible: null, steps: ['Replace build 420 with 421', 'Submit for review'] });
    expect(byId['b-t-430']?.ineligible).toBe('Still processing');
    expect(byId['b-t-400']?.ineligible).toBe('Used by version 3.2.0');
    expect(byId['b-t-415']?.ineligible).toContain('cannot be renamed to 3.3.0');
    expect(byId['b-t-415']?.steps).toBeNull();
  });

  it('a stage that cannot send marks every build with the stage reason', async () => {
    const v = await getAppleProduction(addApp('apple', FIXTURE_IDS.apple.scanner, 'Scanner').id);
    expect(v.sendRefusal).toContain('is approved: release it first');
    expect(v.builds.every((b) => b.ineligible !== null)).toBe(true);
  });

  it('refuses a Google app', async () => {
    await expect(getAppleProduction(addApp('google', FIXTURE_IDS.google.tickets, 'G').id)).rejects.toBeInstanceOf(GuardError);
  });
});
