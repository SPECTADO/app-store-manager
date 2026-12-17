import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { products, storeApps } from '@/db/schema';
import type { ProductRow, StoreAppRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { db } from '@/lib/db';
import { appleVersionSlot } from '@/lib/domain/channels';
import {
  type AppleDraftInput,
  type AppleDraftPlan,
  type AppleDraftStep,
  AppleDraftPlanError,
  planAppleDraft,
  resolveStepVersion,
} from '@/lib/domain/plan-apple-draft';
import {
  type AppleStageDetail,
  OPEN_SUBMISSION_STATES,
  REPLACED,
  RFD,
  allowedAppleActions,
  appleSendEligibility,
  canRemoveSubmissionItem,
  deriveAppleStage,
  isoTime,
  rawVersionState,
  sendToReviewRefusal,
  sortVersions,
  versionState,
} from '@/lib/domain/release-stage';
import type { Actor, AppleReleaseAction, ApplePendingStage, ChannelState, PhasedState } from '@/lib/domain/types';
import type { AppleStore } from '@/lib/stores/apple/interface';
import { chooseDraft, submitRefusal as openSubmissionsRefusal } from '@/lib/stores/apple/submit-plan';
import type { AppleBuild, AppleReleaseContext, AppleSubmission, AppleVersion } from '@/lib/stores/apple/types';
import { type ProgressFn, isStoreError } from '@/lib/stores/errors';
import { registry } from '@/lib/stores/registry';
import { type LoadedStoreApp, assertAllowed, loadStoreApp, runStoreAction } from './common';

/**
 * Apple release wizard service (screens.md "Apple release wizard", domain-model.md §5.1). The wizard keeps no
 * state of its own: the page view and every mutation derive the stage from a fresh `getReleaseContext`, and each
 * mutation re-checks `allowedAppleActions` on that fresh read inside `runStoreAction` before any store write.
 *
 * Audit params that only the fresh read knows (version string, planned steps) are filled into the spec's `params`
 * object inside `check`; runStoreAction writes the pending row after `check`, so they land in the audit row.
 */

export const appStoreConnectUrl = (appId: string) => `https://appstoreconnect.apple.com/apps/${appId}`;

// ── Page lookup ──────────────────────────────────────────────────────────────────────────────────────────────

/** The product and its Apple app (null when none is linked); null when the product does not exist. */
export function findAppleReleaseApp(productId: string): { product: ProductRow; app: StoreAppRow | null } | null {
  const product = db().select().from(products).where(eq(products.id, productId)).get();
  if (!product) return null;
  const app =
    db()
      .select()
      .from(storeApps)
      .where(and(eq(storeApps.productId, productId), eq(storeApps.store, 'apple')))
      .get() ?? null;
  return { product, app };
}

// ── View model (serializable; passed to the page and client forms) ───────────────────────────────────────────

export interface AppleVersionView {
  id: string;
  versionString: string;
  /** effective state (appVersionState, legacy names mapped) */
  state: string;
  /** the store state as reported, for display */
  rawState: string;
  releaseType: AppleVersion['releaseType'];
  createdDate: string;
  build: { id: string; number: string } | null;
  phased: {
    id: string;
    state: PhasedState;
    day: number | null;
    startDate: string | null;
    totalPauseDuration: number | null;
  } | null;
}

export interface AppleSubmissionItemView {
  id: string;
  state: string;
  versionId: string | null;
  /** "Version 2.0.0" or "Other item (e.g. an in-app event)" */
  label: string;
  removable: boolean;
}

export interface AppleSubmissionView {
  id: string;
  state: string;
  items: AppleSubmissionItemView[];
}

export interface AppleBuildOption {
  id: string;
  number: string;
  marketingVersion: string | null;
  uploadedDate: string;
  /** "3.3.1 (420)" */
  label: string;
}

export interface AppleDraftDefaults {
  versionString: string;
  releaseType: 'MANUAL' | 'AFTER_APPROVAL';
  buildId: string;
  whatsNew: string;
  phased: boolean;
}

export interface AppleWizardView {
  storeAppId: string;
  productId: string;
  productName: string;
  appName: string;
  /** App Store Connect app id */
  appId: string;
  consoleUrl: string;
  pending: ApplePendingStage | null;
  rollout: PhasedState | null;
  allowed: AppleReleaseAction[];
  /** the version `pending` describes */
  version: AppleVersionView | null;
  /** the open submission holding it (or the settling one) */
  submission: AppleSubmissionView | null;
  /** the newest READY_FOR_DISTRIBUTION version (its phased release drives the rollout panel) */
  live: AppleVersionView | null;
  /** APP_STORE_ELIGIBLE, VALID, unexpired builds, newest first */
  builds: AppleBuildOption[];
  /** locales of the editable version ([] when no version exists yet) */
  locales: string[];
  /** false on an app's first version: What's New cannot be set */
  whatsNewEnabled: boolean;
  draft: AppleDraftDefaults;
}

export interface AppleWizardMeta {
  storeAppId: string;
  productId: string;
  productName: string;
  appName: string;
  appId: string;
}

function versionView(v: AppleVersion | null): AppleVersionView | null {
  if (!v) return null;
  return {
    id: v.id,
    versionString: v.versionString,
    state: versionState(v),
    rawState: rawVersionState(v),
    releaseType: v.releaseType,
    createdDate: v.createdDate,
    build: v.build ? { ...v.build } : null,
    phased: v.phased
      ? {
          id: v.phased.id,
          state: v.phased.state,
          day: v.phased.day,
          startDate: v.phased.startDate,
          totalPauseDuration: v.phased.totalPauseDuration,
        }
      : null,
  };
}

function submissionView(s: AppleSubmission | null, versions: readonly AppleVersion[]): AppleSubmissionView | null {
  if (!s) return null;
  return {
    id: s.id,
    state: s.state,
    items: s.items.map((i) => {
      const v = i.versionId ? versions.find((x) => x.id === i.versionId) : undefined;
      return {
        id: i.id,
        state: i.state,
        versionId: i.versionId,
        label: v ? `Version ${v.versionString}` : i.versionId ? `Version ${i.versionId}` : 'Other item (e.g. an in-app event)',
        removable: canRemoveSubmissionItem(s, i.id),
      };
    }),
  };
}

/** Eligible builds for a release, newest upload first. */
export function releasableBuilds(builds: readonly AppleBuild[]): AppleBuild[] {
  return builds
    .filter((b) => b.processingState === 'VALID' && !b.expired && b.audience !== 'INTERNAL_ONLY')
    .sort((a, b) => isoTime(b.uploadedDate) - isoTime(a.uploadedDate));
}

export function buildLabel(b: Pick<AppleBuild, 'number' | 'marketingVersion'>): string {
  return b.marketingVersion ? `${b.marketingVersion} (${b.number})` : `Build ${b.number}`;
}

/** "3.2.0" → "3.2.1"; "4" → "4.0.1". Unparseable strings are returned unchanged. */
export function nextPatch(version: string): string {
  const parts = version.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  if (parts.length === 0 || parts.length > 3 || parts.some(Number.isNaN)) return version;
  while (parts.length < 3) parts.push(0);
  return [parts[0], parts[1], (parts[2] ?? 0) + 1].join('.');
}

/** True when the editable version (`stage.version`) is the one the draft form edits. */
function editsExisting(stage: AppleStageDetail): boolean {
  return stage.version !== null && ['draft', 'ready_for_review', 'unresolved'].includes(stage.pending ?? '');
}

/**
 * screens.md: the editable version's string, else the newest eligible build's marketing version (when no version
 * uses it yet), else the next patch of the live version.
 */
export function suggestVersionString(context: AppleReleaseContext, stage: AppleStageDetail): string {
  if (editsExisting(stage) && stage.version) return stage.version.versionString;
  const used = new Set(context.versions.map((v) => v.versionString));
  const marketing = releasableBuilds(context.builds)[0]?.marketingVersion;
  if (marketing && !used.has(marketing)) return marketing;
  const base = stage.live ?? sortVersions(context.versions)[0] ?? null;
  return base ? nextPatch(base.versionString) : '1.0.0';
}

export function buildAppleWizardView(context: AppleReleaseContext, meta: AppleWizardMeta): AppleWizardView {
  const stage = deriveAppleStage(context);
  const builds = releasableBuilds(context.builds);
  const editing = editsExisting(stage) ? stage.version : null;
  const whatsNewEnabled = context.hasLiveHistory || context.versions.some((v) => [RFD, REPLACED].includes(versionState(v)));
  const existingNotes = context.localizations.find((l) => (l.whatsNew ?? '') !== '')?.whatsNew ?? '';
  return {
    ...meta,
    consoleUrl: appStoreConnectUrl(meta.appId),
    pending: stage.pending,
    rollout: stage.rollout,
    allowed: allowedAppleActions(stage),
    version: versionView(stage.version),
    submission: submissionView(stage.submission, context.versions),
    live: versionView(stage.live),
    builds: builds.map((b) => ({
      id: b.id,
      number: b.number,
      marketingVersion: b.marketingVersion,
      uploadedDate: b.uploadedDate,
      label: buildLabel(b),
    })),
    locales: context.localizations.map((l) => l.locale),
    whatsNewEnabled,
    draft: {
      versionString: suggestVersionString(context, stage),
      releaseType: editing?.releaseType === 'AFTER_APPROVAL' ? 'AFTER_APPROVAL' : 'MANUAL',
      buildId: editing?.build?.id ?? builds[0]?.id ?? '',
      whatsNew: editing ? existingNotes : '',
      phased: editing ? editing.phased !== null : false,
    },
  };
}

/** Fresh release context → wizard view. Throws GuardError for an unknown / non-Apple app, StoreError on read failure. */
export async function getAppleWizard(storeAppId: string): Promise<AppleWizardView> {
  const loaded = await loadStoreApp(storeAppId);
  if (loaded.app.store !== 'apple') throw new GuardError('This is not an Apple app');
  const context = await registry.apple(loaded.account).getReleaseContext(loaded.app.storeRef);
  return buildAppleWizardView(context, {
    storeAppId: loaded.app.id,
    productId: loaded.product.id,
    productName: loaded.product.name,
    appName: loaded.app.name,
    appId: loaded.app.storeRef,
  });
}

// ── Mutations ────────────────────────────────────────────────────────────────────────────────────────────────

const target = (what: string) => (l: LoadedStoreApp) => `${l.product.name} · App Store ${what}`;

/** Fresh read + stage. */
async function freshStage(store: AppleStore, appId: string): Promise<{ context: AppleReleaseContext; stage: AppleStageDetail }> {
  const context = await store.getReleaseContext(appId);
  return { context, stage: deriveAppleStage(context) };
}

const STALE = 'The release changed since the page was loaded: reload the wizard';

/** C2 (screens.md §2): the typed token must equal the value computed from fresh store data. */
export function assertConfirm(expected: string, confirm: string | undefined): void {
  if (!z.literal(expected).safeParse(confirm).success) {
    throw new GuardError(`Type "${expected}" exactly to confirm`);
  }
}

function requireVersion(stage: AppleStageDetail, versionId: string): AppleVersion {
  if (!stage.version || stage.version.id !== versionId) throw new GuardError(STALE);
  return stage.version;
}

function requireSubmission(stage: AppleStageDetail, submissionId: string): AppleSubmission {
  if (!stage.submission || stage.submission.id !== submissionId) throw new GuardError(STALE);
  return stage.submission;
}

export interface SaveAppleDraftResult {
  versionId: string;
  /** the step ops executed, in order ([] when nothing changed) */
  steps: AppleDraftStep['op'][];
  whatsNewSkipped: boolean;
  locales: string[];
}

/**
 * saveDraft: executes only the `planAppleDraft` diffs computed on the fresh read (create/reuse version, set build,
 * What's New per locale, phased on/off). Safe to re-run after a partial failure: the next plan holds only the
 * remaining steps. Progress `{ planned, done, versionId }` is persisted after every step.
 */
export async function saveAppleDraft(actor: Actor, storeAppId: string, input: AppleDraftInput): Promise<SaveAppleDraftResult> {
  let plan: AppleDraftPlan | undefined;
  const params: Record<string, unknown> = {
    versionString: input.versionString,
    releaseType: input.releaseType,
    buildId: input.buildId ?? undefined,
    phased: input.phased,
  };
  return runStoreAction({
    actor,
    storeAppId,
    store: 'apple',
    action: 'apple.release.draft_save',
    target: target(`version ${input.versionString}`),
    params,
    check: async ({ loaded, store }) => {
      const { context, stage } = await freshStage(store, loaded.app.storeRef);
      assertAllowed(allowedAppleActions(stage), 'saveDraft', `The version cannot be edited now (${stage.pending ?? 'unknown state'})`);
      if (input.buildId && !releasableBuilds(context.builds).some((b) => b.id === input.buildId)) {
        throw new GuardError('The selected build is not an App Store eligible build of this app');
      }
      try {
        plan = planAppleDraft(context, input);
      } catch (e) {
        if (e instanceof AppleDraftPlanError) throw new GuardError(e.message);
        throw e;
      }
      params.versionId = plan.versionId ?? undefined;
      params.steps = plan.steps.map((s) => s.op);
    },
    run: async ({ loaded, store, onProgress }) => {
      if (!plan) throw new Error('saveAppleDraft: no plan');
      return executeDraftPlan(store, loaded.app.storeRef, plan, onProgress);
    },
  });
}

async function executeDraftPlan(
  store: AppleStore,
  appId: string,
  plan: AppleDraftPlan,
  onProgress: ProgressFn,
): Promise<SaveAppleDraftResult> {
  const planned = plan.steps.map((s) => s.op);
  const done: AppleDraftStep['op'][] = [];
  let createdId: string | null = null;
  let locales: string[] = [];
  const report = (extra: Record<string, unknown> = {}) =>
    onProgress({ planned, done: [...done], versionId: plan.versionId ?? createdId, ...extra });

  for (const step of plan.steps) {
    try {
      const out = await runDraftStep(store, appId, step, createdId, (p) => report({ whatsNew: p }));
      createdId = out.createdId ?? createdId;
      locales = out.locales ?? locales;
    } catch (e) {
      // withAudit stores a StoreError's progress as the final progress: keep the step record in it.
      if (isStoreError(e)) {
        e.progress = { planned, done: [...done], failedStep: step.op, versionId: plan.versionId ?? createdId, ...e.progress };
      }
      throw e;
    }
    done.push(step.op);
    await report();
  }
  return {
    versionId: resolveStepVersion(plan.versionId, createdId),
    steps: done,
    whatsNewSkipped: plan.whatsNewSkipped,
    locales,
  };
}

/** One planner step; `createdId` is the version created by an earlier createVersion step (versionId: null). */
async function runDraftStep(
  store: AppleStore,
  appId: string,
  step: AppleDraftStep,
  createdId: string | null,
  onLocaleProgress: ProgressFn,
): Promise<{ createdId?: string; locales?: string[] }> {
  switch (step.op) {
    case 'createVersion': {
      const v = await store.createVersion(appId, {
        versionString: step.versionString,
        releaseType: step.releaseType,
        ...(step.buildId ? { buildId: step.buildId } : {}),
      });
      return { createdId: v.id };
    }
    case 'updateVersion':
      await store.updateVersion(step.versionId, step.patch);
      return {};
    case 'setVersionBuild':
      await store.setVersionBuild(step.versionId, step.buildId);
      return {};
    case 'setWhatsNew':
      return store.setWhatsNew(resolveStepVersion(step.versionId, createdId), step.text, onLocaleProgress);
    case 'enablePhasedRelease':
      await store.enablePhasedRelease(resolveStepVersion(step.versionId, createdId));
      return {};
    case 'disablePhasedRelease':
      await store.disablePhasedRelease(step.phasedId);
      return {};
  }
}

/** Submit for review. Reuses a READY_FOR_REVIEW draft submission (the adapter); progress records submissionId. */
export async function submitAppleReview(
  actor: Actor,
  storeAppId: string,
  versionId: string,
): Promise<{ submissionId: string; reused: boolean }> {
  const params: Record<string, unknown> = { versionId };
  return runStoreAction({
    actor,
    storeAppId,
    store: 'apple',
    action: 'apple.release.submit',
    target: target('submit for review'),
    params,
    check: async ({ loaded, store }) => {
      const { stage } = await freshStage(store, loaded.app.storeRef);
      assertAllowed(allowedAppleActions(stage), 'submitForReview', submitRefusal(stage));
      const v = requireVersion(stage, versionId);
      params.versionString = v.versionString;
      params.buildId = v.build?.id;
    },
    run: ({ loaded, store, onProgress }) => store.submitForReview(loaded.app.storeRef, versionId, onProgress),
  });
}

function submitRefusal(stage: AppleStageDetail): string {
  switch (stage.pending) {
    case 'settling':
      return 'The previous submission is still cancelling or completing: wait, then refresh';
    case 'in_review':
      return 'The version is already in review';
    case 'unresolved':
      return 'Resolve the rejected items first (Resolve & resubmit or Remove item)';
    case 'draft':
    case 'ready_for_review':
      return 'Choose a build and save the draft before submitting';
    default:
      return `Submitting is not available now (${stage.pending ?? 'unknown state'})`;
  }
}

export async function cancelAppleReview(actor: Actor, storeAppId: string, submissionId: string): Promise<void> {
  const params: Record<string, unknown> = {};
  return runStoreAction({
    actor,
    storeAppId,
    store: 'apple',
    action: 'apple.release.cancel_review',
    target: target(`cancel review ${submissionId}`),
    params,
    check: async ({ loaded, store }) => {
      const { stage } = await freshStage(store, loaded.app.storeRef);
      assertAllowed(allowedAppleActions(stage), 'cancelReview', `Nothing to cancel now (${stage.pending ?? 'unknown state'})`);
      requireSubmission(stage, submissionId);
      params.versionId = stage.version?.id;
      params.versionString = stage.version?.versionString;
    },
    run: ({ store }) => store.cancelReview(submissionId),
  });
}

/** Marks every REJECTED item resolved, then submits again (unresolved stage only). */
export async function resubmitAppleReview(
  actor: Actor,
  storeAppId: string,
  submissionId: string,
): Promise<{ resolvedItemIds: string[] }> {
  const params: Record<string, unknown> = {};
  return runStoreAction({
    actor,
    storeAppId,
    store: 'apple',
    action: 'apple.release.resubmit',
    target: target(`resubmit ${submissionId}`),
    params,
    check: async ({ loaded, store }) => {
      const { stage } = await freshStage(store, loaded.app.storeRef);
      assertAllowed(allowedAppleActions(stage), 'resolveAndResubmit', 'Only a submission with unresolved issues can be resubmitted');
      const s = requireSubmission(stage, submissionId);
      if (s.state !== 'UNRESOLVED_ISSUES') throw new GuardError(STALE);
      params.versionId = stage.version?.id;
      params.versionString = stage.version?.versionString;
      params.buildId = stage.version?.build?.id;
    },
    run: ({ store, onProgress }) => store.resolveAndResubmit(submissionId, onProgress),
  });
}

/** Removes one REJECTED item (it cannot be re-added); removing every rejected item completes the submission. */
export async function removeAppleSubmissionItem(
  actor: Actor,
  storeAppId: string,
  submissionId: string,
  itemId: string,
): Promise<void> {
  const params: Record<string, unknown> = { itemId };
  return runStoreAction({
    actor,
    storeAppId,
    store: 'apple',
    action: 'apple.release.item_remove',
    target: target(`remove item ${itemId}`),
    params,
    check: async ({ loaded, store }) => {
      const { context, stage } = await freshStage(store, loaded.app.storeRef);
      assertAllowed(allowedAppleActions(stage), 'removeSubmissionItem', 'Items can only be removed from a submission with unresolved issues');
      const s = requireSubmission(stage, submissionId);
      if (!canRemoveSubmissionItem(s, itemId)) throw new GuardError('Only a rejected item of this submission can be removed');
      const item = s.items.find((i) => i.id === itemId);
      const v = item?.versionId ? context.versions.find((x) => x.id === item.versionId) : undefined;
      params.itemType = item?.versionId ? 'appStoreVersion' : 'other';
      params.versionId = v?.id ?? stage.version?.id;
      params.versionString = v?.versionString ?? stage.version?.versionString;
    },
    run: ({ store }) => store.removeSubmissionItem(itemId),
  });
}

/** Release an approved version (irreversible). C2: `confirm` must equal the version string. */
export async function releaseAppleVersion(
  actor: Actor,
  storeAppId: string,
  versionId: string,
  confirm: string | undefined,
): Promise<void> {
  const params: Record<string, unknown> = { versionId };
  return runStoreAction({
    actor,
    storeAppId,
    store: 'apple',
    action: 'apple.release.release',
    target: target('release'),
    params,
    check: async ({ loaded, store }) => {
      const { stage } = await freshStage(store, loaded.app.storeRef);
      assertAllowed(
        allowedAppleActions(stage),
        'releaseVersion',
        `Only an approved version awaiting release can be released (${stage.pending ?? 'unknown state'})`,
      );
      const v = requireVersion(stage, versionId);
      params.versionString = v.versionString;
      assertConfirm(v.versionString, confirm);
    },
    run: ({ store }) => store.releaseVersion(versionId),
  });
}

export type ApplePhasedTarget = 'PAUSED' | 'ACTIVE' | 'COMPLETE';

const PHASED_ACTION: Record<ApplePhasedTarget, AppleReleaseAction> = {
  PAUSED: 'pausePhased',
  ACTIVE: 'resumePhased',
  COMPLETE: 'completePhased',
};

/** Pause / resume / complete the live version's phased release. COMPLETE is C2 (type the live version string). */
export async function setApplePhasedState(
  actor: Actor,
  storeAppId: string,
  phasedId: string,
  state: ApplePhasedTarget,
  confirm?: string,
): Promise<void> {
  const params: Record<string, unknown> = { op: state };
  return runStoreAction({
    actor,
    storeAppId,
    store: 'apple',
    action: 'apple.release.phased_set',
    target: target(`phased release → ${state}`),
    params,
    check: async ({ loaded, store }) => {
      const { stage } = await freshStage(store, loaded.app.storeRef);
      assertAllowed(
        allowedAppleActions(stage),
        PHASED_ACTION[state],
        `The phased release cannot change to ${state} now (${stage.rollout ?? 'none'})`,
      );
      if (!stage.live || stage.live.phased?.id !== phasedId) throw new GuardError(STALE);
      params.versionId = stage.live.id;
      params.versionString = stage.live.versionString;
      if (state === 'COMPLETE') assertConfirm(stage.live.versionString, confirm);
    },
    run: ({ store }) => store.setPhasedState(phasedId, state),
  });
}

/** Arm or disarm the phased release of an approved version (awaiting_release; disarm only while INACTIVE). */
export async function setApplePhasedArmed(actor: Actor, storeAppId: string, versionId: string, enabled: boolean): Promise<void> {
  const params: Record<string, unknown> = { versionId, op: enabled ? 'enable' : 'disable' };
  let phasedId: string | null = null;
  return runStoreAction({
    actor,
    storeAppId,
    store: 'apple',
    action: 'apple.release.phased_set',
    target: target(enabled ? 'enable phased release' : 'disable phased release'),
    params,
    check: async ({ loaded, store }) => {
      const { stage } = await freshStage(store, loaded.app.storeRef);
      assertAllowed(
        allowedAppleActions(stage),
        enabled ? 'enablePhased' : 'disablePhased',
        enabled ? 'A phased release cannot be enabled now' : 'The phased release can only be disabled before it starts',
      );
      const v = requireVersion(stage, versionId);
      params.versionString = v.versionString;
      phasedId = v.phased?.id ?? null;
    },
    run: async ({ store }) => {
      if (enabled) {
        await store.enablePhasedRelease(versionId);
        return;
      }
      if (!phasedId) throw new GuardError(STALE);
      await store.disablePhasedRelease(phasedId);
    },
  });
}

// ── One-step send (design v2-rework §4.3) ────────────────────────────────────────────────────────────────────

/** versionString is not an input: it is always the build's marketingVersion (§3.5) */
export interface AppleSendInput {
  buildId: string;
  releaseType: 'MANUAL' | 'AFTER_APPROVAL';
  phased: boolean;
  whatsNew?: string | null;
  whatsNewPrefill?: string | null;
}

export interface AppleSendResult {
  versionId: string;
  submissionId: string;
  reused: boolean;
  /** the human-readable steps that were executed, in order (the last one is the submit) */
  steps: string[];
}

interface AppleSendPrepared {
  build: AppleBuild;
  versionString: string;
  stage: AppleStageDetail;
  plan: AppleDraftPlan;
  /** human-readable, for the dialog and the result */
  steps: string[];
}

const releaseTypeText = (t: 'MANUAL' | 'AFTER_APPROVAL') => (t === 'AFTER_APPROVAL' ? 'automatic release after approval' : 'manual release after approval');

/** The planner ops as sentences; `stage.version` is the reused editable version (null when one is created). */
function describeSteps(plan: AppleDraftPlan, stage: AppleStageDetail, build: AppleBuild): string[] {
  const editable = plan.versionId ? stage.version : null;
  const out: string[] = [];
  for (const step of plan.steps) {
    switch (step.op) {
      case 'createVersion':
        out.push(`Create version ${step.versionString}${step.buildId ? ` with build ${build.number}` : ''}`);
        break;
      case 'updateVersion':
        if (step.patch.versionString !== undefined) {
          out.push(`Rename version ${editable?.versionString ?? ''} to ${step.patch.versionString}`);
        }
        if (step.patch.releaseType !== undefined) out.push(`Set the release to ${releaseTypeText(step.patch.releaseType)}`);
        break;
      case 'setVersionBuild':
        out.push(
          editable?.build
            ? `Replace build ${editable.build.number} with ${build.number}`
            : `Attach build ${build.number}`,
        );
        break;
      case 'setWhatsNew':
        out.push("Set What's New in every locale");
        break;
      case 'enablePhasedRelease':
        out.push('Enable the phased release');
        break;
      case 'disablePhasedRelease':
        out.push('Disable the phased release');
        break;
    }
  }
  out.push('Submit for review');
  return out;
}

/**
 * Every predictable refusal of the one-step send, in order, on one release context and with no write (the guard of
 * `sendAppleBuildToReview` and the dry run of `describeAppleSend`). Throws GuardError.
 */
function prepareAppleSend(context: AppleReleaseContext, input: AppleSendInput): AppleSendPrepared {
  const stage = deriveAppleStage(context);
  const stageRefusal = sendToReviewRefusal(stage);
  if (stageRefusal) throw new GuardError(stageRefusal);

  const build = context.builds.find((b) => b.id === input.buildId);
  if (!build) throw new GuardError('The selected build was not found among the newest 50 uploads of the store: reload the page');
  const ineligible = appleSendEligibility(build, context.versions);
  if (ineligible) throw new GuardError(`This build cannot be sent: ${ineligible.text}`);
  // appleSendEligibility guarantees a marketing version
  const versionString = build.marketingVersion ?? '';

  let plan: AppleDraftPlan;
  try {
    plan = planAppleDraft(context, { ...input, versionString });
  } catch (e) {
    if (e instanceof AppleDraftPlanError) throw new GuardError(e.message);
    throw e;
  }

  // A version holding a build of another train cannot be renamed (the store refuses it, §2.5): refuse up front.
  const editable = plan.versionId !== null ? stage.version : null;
  if (editable?.build && editable.versionString !== versionString) {
    const heldBuild = editable.build;
    const held = context.builds.find((b) => b.id === heldBuild.id);
    if (held?.marketingVersion && held.marketingVersion !== versionString) {
      throw new GuardError(
        `Version ${editable.versionString} already holds build ${held.number} of version ${held.marketingVersion}, so it cannot be renamed to ${versionString}: remove that version in App Store Connect, then send again`,
      );
    }
  }

  // The rules store.submitForReview would apply, on the same context: refuse here, before the first write.
  const open = context.submissions.filter((s) => OPEN_SUBMISSION_STATES.includes(s.state));
  const submitRefused = openSubmissionsRefusal(open);
  if (submitRefused) throw new GuardError(submitRefused);
  if (plan.versionId !== null) {
    const choice = chooseDraft(
      open.filter((s) => s.state === 'READY_FOR_REVIEW'),
      plan.versionId,
    );
    if ('refusal' in choice) throw new GuardError(choice.refusal);
  }
  return { build, versionString, stage, plan, steps: describeSteps(plan, stage, build) };
}

/** Dry run for the dialog: the steps the send would execute on `context`; throws GuardError on a refusal. */
export function describeAppleSend(context: AppleReleaseContext, input: AppleSendInput): string[] {
  return prepareAppleSend(context, input).steps;
}

/** The audit target needs the version and build, which only the store read knows; falls back to the build id. */
async function sendTarget(storeAppId: string, buildId: string): Promise<string> {
  try {
    const loaded = await loadStoreApp(storeAppId);
    if (loaded.app.store === 'apple') {
      const context = await registry.apple(loaded.account).getReleaseContext(loaded.app.storeRef);
      const b = context.builds.find((x) => x.id === buildId);
      if (b) return `${loaded.product.name} · App Store ← ${b.marketingVersion ?? '?'} (${b.number})`;
    }
    return `${loaded.product.name} · App Store ← build ${buildId}`;
  } catch {
    return 'Unknown store app'; // runStoreAction audits the real failure
  }
}

/**
 * One step from "a build" to "submitted": executes the planner diffs (create / rename / replace build / What's New /
 * phased), then submits. Every predictable refusal comes before the first write (`prepareAppleSend`). Resumable: each
 * step is a diff against fresh store state, so after a partial failure the same call plans only what is missing.
 * Progress is one growing object `{ planned, done, versionId, submissionId?, reused?, submit? }`.
 */
export async function sendAppleBuildToReview(actor: Actor, storeAppId: string, input: AppleSendInput): Promise<AppleSendResult> {
  let prepared: AppleSendPrepared | undefined;
  const params: Record<string, unknown> = {
    buildId: input.buildId,
    releaseType: input.releaseType,
    phased: input.phased,
  };
  const target = await sendTarget(storeAppId, input.buildId);
  return runStoreAction({
    actor,
    storeAppId,
    store: 'apple',
    action: 'apple.release.send',
    target,
    params,
    check: async ({ loaded, store }) => {
      const context = await store.getReleaseContext(loaded.app.storeRef);
      prepared = prepareAppleSend(context, input);
      params.versionString = prepared.versionString;
      params.buildNumber = prepared.build.number;
      params.steps = [...prepared.plan.steps.map((s) => s.op), 'submit'];
      // an existing version is reused: its id is known now (a created one only exists after the write)
      if (prepared.plan.versionId !== null) params.versionId = prepared.plan.versionId;
    },
    run: async ({ loaded, store, onProgress }) => {
      if (!prepared) throw new Error('sendAppleBuildToReview: no plan');
      const { plan, steps } = prepared;
      const appId = loaded.app.storeRef;
      let draft: Record<string, unknown> = {
        planned: plan.steps.map((s) => s.op),
        done: [],
        versionId: plan.versionId,
      };
      const saved = await executeDraftPlan(store, appId, plan, (p) => {
        draft = p;
        return onProgress(p);
      });
      draft = { ...draft, versionId: saved.versionId };
      try {
        const submitted = await store.submitForReview(appId, saved.versionId, (p) =>
          onProgress({ ...draft, ...(typeof p.submissionId === 'string' ? { submissionId: p.submissionId } : {}), submit: p }),
        );
        await onProgress({ ...draft, submissionId: submitted.submissionId, reused: submitted.reused });
        return { versionId: saved.versionId, submissionId: submitted.submissionId, reused: submitted.reused, steps };
      } catch (e) {
        // withAudit stores a StoreError's progress as the final progress: keep the draft-step record in it.
        if (isStoreError(e)) {
          const submit = e.progress;
          e.progress = {
            ...draft,
            ...(typeof submit?.submissionId === 'string' ? { submissionId: submit.submissionId } : {}),
            failedStep: 'submit',
            ...(submit ? { submit } : {}),
          };
        }
        throw e;
      }
    },
  });
}

// ── Production view (live state + send form) ────────────────────────────────────────────────────────────────

export interface AppleLiveView {
  versionId: string;
  versionString: string;
  /** the build of the live version, joined from the builds of the context when present */
  build: { number: string; uploadedDate: string | null; processingState: string | null } | null;
  /** ChannelState of `appleVersionSlot` (available, rolling_out, halted, ...) */
  state: ChannelState;
  hint: string | null;
  releaseType: AppleVersion['releaseType'];
  phased: { state: PhasedState; day: number | null } | null;
}

export interface AppleSendBuildOption extends AppleBuildOption {
  processingState: string;
  /** why the build cannot be sent (disabled row), else null */
  ineligible: string | null;
  /** dry-run steps for the form defaults; null for an ineligible build */
  steps: string[] | null;
}

export interface AppleProductionView {
  storeAppId: string;
  productId: string;
  productName: string;
  appName: string;
  appId: string;
  consoleUrl: string;
  live: AppleLiveView | null;
  /** the existing wizard view: pending stage, allowed actions, version, submission, locales, draft defaults */
  wizard: AppleWizardView;
  /** why the one-step send is not offered at this stage; null = offered */
  sendRefusal: string | null;
  /** every build of the context, newest first */
  builds: AppleSendBuildOption[];
  /** form defaults of the send */
  send: { buildId: string; releaseType: 'MANUAL' | 'AFTER_APPROVAL'; phased: boolean; whatsNew: string };
  /** the editable version when it already carries a build: "prepared but not submitted" */
  prepared: { versionString: string; buildNumber: string } | null;
}

function liveView(stage: AppleStageDetail, context: AppleReleaseContext): AppleLiveView | null {
  const v = stage.live;
  if (!v) return null;
  const slot = appleVersionSlot(v);
  const b = v.build ? context.builds.find((x) => x.id === v.build?.id) : undefined;
  return {
    versionId: v.id,
    versionString: v.versionString,
    build: v.build ? { number: v.build.number, uploadedDate: b?.uploadedDate ?? null, processingState: b?.processingState ?? null } : null,
    state: slot.state,
    hint: slot.hint ?? null,
    releaseType: v.releaseType,
    phased: v.phased ? { state: v.phased.state, day: v.phased.day } : null,
  };
}

export function buildAppleProductionView(context: AppleReleaseContext, meta: AppleWizardMeta): AppleProductionView {
  const stage = deriveAppleStage(context);
  const wizard = buildAppleWizardView(context, meta);
  const sendRefusal = sendToReviewRefusal(stage);
  const editing = editsExisting(stage) ? stage.version : null;
  const defaults = { releaseType: wizard.draft.releaseType, phased: wizard.draft.phased, whatsNew: wizard.draft.whatsNew };

  const options = [...context.builds]
    .sort((a, b) => isoTime(b.uploadedDate) - isoTime(a.uploadedDate))
    .map((b): AppleSendBuildOption => {
      let ineligible: string | null = appleSendEligibility(b, context.versions)?.text ?? sendRefusal;
      let steps: string[] | null = null;
      if (!ineligible) {
        try {
          steps = describeAppleSend(context, { buildId: b.id, ...defaults, whatsNewPrefill: defaults.whatsNew });
        } catch (e) {
          if (!(e instanceof GuardError)) throw e;
          ineligible = e.message;
        }
      }
      return {
        id: b.id,
        number: b.number,
        marketingVersion: b.marketingVersion,
        uploadedDate: b.uploadedDate,
        label: buildLabel(b),
        processingState: b.processingState,
        ineligible,
        steps,
      };
    });
  const editBuild = editing?.build ? options.find((o) => o.id === editing.build?.id && !o.ineligible) : undefined;
  const buildId = editBuild?.id ?? options.find((o) => !o.ineligible)?.id ?? '';
  return {
    storeAppId: meta.storeAppId,
    productId: meta.productId,
    productName: meta.productName,
    appName: meta.appName,
    appId: meta.appId,
    consoleUrl: wizard.consoleUrl,
    live: liveView(stage, context),
    wizard,
    sendRefusal,
    builds: options,
    send: { buildId, ...defaults },
    prepared: editing?.build ? { versionString: editing.versionString, buildNumber: editing.build.number } : null,
  };
}

/** Fresh release context → production view. Throws GuardError for an unknown / non-Apple app, StoreError on read failure. */
export async function getAppleProduction(storeAppId: string): Promise<AppleProductionView> {
  const loaded = await loadStoreApp(storeAppId);
  if (loaded.app.store !== 'apple') throw new GuardError('This is not an Apple app');
  const context = await registry.apple(loaded.account).getReleaseContext(loaded.app.storeRef);
  return buildAppleProductionView(context, {
    storeAppId: loaded.app.id,
    productId: loaded.product.id,
    productName: loaded.product.name,
    appName: loaded.app.name,
    appId: loaded.app.storeRef,
  });
}
