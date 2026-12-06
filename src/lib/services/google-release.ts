import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { products, snapshots, storeApps } from '@/db/schema';
import type { ProductRow, StoreAppRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { db } from '@/lib/db';
import { playReleaseSlot } from '@/lib/domain/channels';
import { type PlayCandidate, defaultReleaseCandidate, playCandidates, playSendEligibility } from '@/lib/domain/play-candidates';
import {
  type JoinedRelease,
  type PlayStageDetail,
  allowedPlayActions,
  derivePlayStage,
  joinReleases,
  compareVersionCodes,
  maxVersionCode,
  playRawState,
} from '@/lib/domain/release-stage';
import type { Actor, ChannelState, ManagedPublishing, PlayReleaseAction, PlayReleaseStage } from '@/lib/domain/types';
import { IN_REVIEW_MESSAGE } from '@/lib/stores/errors';
import { type PlanContext, planTrackUpdate, releaseKey } from '@/lib/stores/google/plan-track-update';
import type {
  PlayCommitResult,
  PlayLifecycle,
  PlayReleaseContext,
  PlayStatus,
  PlayTrackRelease,
  PromoteInput,
  RolloutInput,
  RolloutOp,
} from '@/lib/stores/google/types';
import { registry } from '@/lib/stores/registry';
import { type LoadedStoreApp, assertAllowed, loadStoreApp, runStoreAction } from './common';

/**
 * Play release wizard service (screens.md "Play release wizard", domain-model.md §5.2). Every commit goes through
 * the adapter's edit protocol with ERROR_IF_IN_REVIEW (ADR-0013). Each mutation derives the production stage from a
 * fresh `getReleaseContext` inside `runStoreAction` and re-checks `allowedPlayActions`; it also runs the planner on
 * that fresh read, so a changed track (supersede list, fraction) is refused before any edit is opened.
 *
 * Audit params known only after the fresh read (superseded labels, from→to fraction) are filled into the spec's
 * `params` object inside `check`; runStoreAction writes the pending row after `check`.
 */

export const PLAY_CONSOLE_URL = 'https://play.google.com/console';
const PRODUCTION = 'production';

// ── Page lookup ──────────────────────────────────────────────────────────────────────────────────────────────

/** The product and its Google app (null when none is linked); null when the product does not exist. */
export function findPlayReleaseApp(productId: string): { product: ProductRow; app: StoreAppRow | null } | null {
  const product = db().select().from(products).where(eq(products.id, productId)).get();
  if (!product) return null;
  const app =
    db()
      .select()
      .from(storeApps)
      .where(and(eq(storeApps.productId, productId), eq(storeApps.store, 'google')))
      .get() ?? null;
  return { product, app };
}

/** versionCode → last seen release name, carried in the snapshot (labels survive after a track moves on). */
function snapshotVersionLabels(storeAppId: string): Record<string, string> {
  const row = db().select({ data: snapshots.data }).from(snapshots).where(eq(snapshots.storeAppId, storeAppId)).get();
  return row?.data?.google?.versionLabels ?? {};
}

// ── View model ───────────────────────────────────────────────────────────────────────────────────────────────

export interface PlayReleaseView {
  /** releaseKey: sorted versionCodes, comma-joined */
  key: string;
  versionCodes: string[];
  /** "3.3.0 (330)" */
  label: string;
  status: PlayStatus | null;
  /** 0..1 */
  fraction: number | null;
  lifecycle: PlayLifecycle | null;
  rawState: string;
  /** "halted at 20 %", "live", "in review", … */
  stateText: string;
  /** "3.3.0 (330), halted at 20 %" */
  description: string;
}

export interface PlayCandidateView {
  versionCode: string;
  label: string;
  where: string;
  name: string | null;
  /** an app bundle (AAB) or an APK */
  type: 'bundle' | 'apk';
  /** existing notes (first language) for the prefill */
  notes: string;
  /** why this build cannot be sent to production now (`playSendEligibility`); null = eligible */
  ineligible: string | null;
}

export interface PlayWizardView {
  storeAppId: string;
  productId: string;
  productName: string;
  appName: string;
  packageName: string;
  consoleUrl: string;
  stage: PlayReleaseStage;
  allowed: PlayReleaseAction[];
  managedPublishing: ManagedPublishing;
  /** the release the stage describes (null for idle) */
  pending: PlayReleaseView | null;
  /** every production release (track ∪ summaries) */
  production: PlayReleaseView[];
  candidates: PlayCandidateView[];
  defaultVersionCode: string | null;
  languages: string[];
  /** planner dry-run of a new production release: what it drops */
  dryRun: { superseded: PlayReleaseView[]; retiredOnFull: PlayReleaseView[] };
  /** releaseKeys the user confirms by submitting (posted back as expectSuperseded) */
  expectSuperseded: string[];
}

export interface PlayWizardMeta {
  storeAppId: string;
  productId: string;
  productName: string;
  appName: string;
  packageName: string;
  managedPublishing: ManagedPublishing;
  versionLabels: Record<string, string>;
}

/** One release of the production track that users have (or are getting): fully live, rolling out or halted. */
export interface PlayLiveRelease {
  key: string;
  versionCodes: string[];
  /** release name (falls back to the snapshot label, then "build N") */
  name: string | null;
  /** highest versionCode */
  build: string | null;
  state: Exclude<ChannelState, 'empty'>;
  rawState: string;
  /** raw Play lifecycle of the release summary */
  lifecycle: PlayLifecycle | null;
  /** 0..1 while a staged rollout runs or is halted */
  fraction: number | null;
  hint: string | null;
}

/** Everything the production page needs: the wizard view plus the live releases (design v2-rework §4.4). */
export interface PlayProductionView extends PlayWizardView {
  /** the fully live release and, during a staged rollout, the rolling one next to it (newest first) */
  live: PlayLiveRelease[];
}

const pct = (f: number) => `${Math.round(f * 1000) / 10} %`;

function releaseDisplayName(versionCodes: readonly string[], name: string | null, labels: Record<string, string>): string {
  const max = maxVersionCode(versionCodes);
  return `${name ?? labels[max] ?? `build ${max}`} (${max})`;
}

function stateText(status: PlayStatus | null, fraction: number | null, lifecycle: PlayLifecycle | null): string {
  if (lifecycle === 'NOT_APPROVED') return 'rejected';
  if (lifecycle === 'IN_REVIEW') return 'in review';
  if (lifecycle === 'APPROVED_NOT_PUBLISHED') return 'approved, not published';
  if (lifecycle === 'NOT_SENT_FOR_REVIEW') return 'not sent for review';
  if (lifecycle === 'DRAFT' || status === 'draft') return 'draft';
  if (status === 'inProgress') return fraction !== null ? `rolling out at ${pct(fraction)}` : 'rolling out';
  if (status === 'halted') return fraction !== null ? `halted at ${pct(fraction)}` : 'halted';
  if (status === 'completed') return 'live';
  return status ?? lifecycle ?? 'unknown';
}

function joinedView(j: JoinedRelease, labels: Record<string, string>): PlayReleaseView {
  const status = j.release?.status ?? null;
  const fraction = j.release?.userFraction ?? null;
  const lifecycle = j.summary?.lifecycle ?? null;
  const label = releaseDisplayName(j.versionCodes, j.release?.name ?? j.summary?.releaseName ?? null, labels);
  const text = stateText(status, fraction, lifecycle);
  return {
    key: releaseKey(j),
    versionCodes: [...j.versionCodes],
    label,
    status,
    fraction,
    lifecycle,
    rawState: playRawState(j),
    stateText: text,
    description: `${label}, ${text}`,
  };
}

/** A planner release (no summary), labelled with the lifecycle Play reports for it when known. */
function plannedView(r: PlayTrackRelease, joined: readonly JoinedRelease[], labels: Record<string, string>): PlayReleaseView {
  const key = releaseKey(r);
  const match = joined.find((j) => j.release && releaseKey(j.release) === key);
  return match ? joinedView(match, labels) : joinedView({ release: r, summary: null, versionCodes: r.versionCodes, maxVersionCode: maxVersionCode(r.versionCodes) }, labels);
}

function productionReleases(context: PlayReleaseContext): PlayTrackRelease[] {
  return context.tracks.find((t) => t.track === PRODUCTION)?.releases ?? [];
}

function planContext(context: PlayReleaseContext, dryRun: boolean): PlanContext {
  const candidates = playCandidates({ tracks: context.tracks, bundles: context.bundles, apks: context.apks }).map((c) => c.versionCode);
  return {
    languages: [...context.languages],
    candidates,
    knownReleases: context.tracks.flatMap((t) => t.releases),
    notApprovedKeys: context.productionSummaries.filter((s) => s.lifecycle === 'NOT_APPROVED').map(releaseKey),
    dryRun,
  };
}

function freshStage(context: PlayReleaseContext): PlayStageDetail {
  return derivePlayStage({ releases: productionReleases(context), summaries: context.productionSummaries });
}

function candidateView(c: PlayCandidate, production: readonly PlayTrackRelease[]): PlayCandidateView {
  return {
    versionCode: c.versionCode,
    label: c.label,
    where: c.where,
    name: c.name,
    type: c.type,
    notes: c.releaseNotes[0]?.text ?? '',
    ineligible: playSendEligibility(c, production)?.text ?? null,
  };
}

export function buildPlayWizardView(context: PlayReleaseContext, meta: PlayWizardMeta): PlayWizardView {
  const { versionLabels, ...rest } = meta;
  const stage = freshStage(context);
  const releases = productionReleases(context);
  const joined = joinReleases(releases, context.productionSummaries);
  const candidates = playCandidates(
    { tracks: context.tracks, bundles: context.bundles, apks: context.apks, productionSummaries: context.productionSummaries },
    versionLabels,
  );
  const fallback = defaultReleaseCandidate(candidates.filter((c) => playSendEligibility(c, releases) === null)) ?? defaultReleaseCandidate(candidates);

  let superseded: PlayReleaseView[] = [];
  let retiredOnFull: PlayReleaseView[] = [];
  if (fallback) {
    // The supersede list does not depend on the chosen build: every start drops the pending release(s).
    const plan = planTrackUpdate(
      releases,
      { track: PRODUCTION, versionCode: fallback.versionCode, status: 'completed', expectSuperseded: [] },
      planContext(context, true),
    );
    superseded = plan.superseded.map((r) => plannedView(r, joined, versionLabels));
    retiredOnFull = plan.retired.map((r) => plannedView(r, joined, versionLabels));
  }

  return {
    ...rest,
    consoleUrl: PLAY_CONSOLE_URL,
    stage: stage.stage,
    allowed: allowedPlayActions(stage.stage),
    pending: stage.pending ? joinedView(stage.pending, versionLabels) : null,
    production: joined.map((j) => joinedView(j, versionLabels)),
    candidates: candidates.map((c) => candidateView(c, releases)),
    defaultVersionCode: fallback?.versionCode ?? null,
    languages: [...context.languages],
    dryRun: { superseded, retiredOnFull },
    expectSuperseded: superseded.map((s) => s.key),
  };
}

const LIVE_STATES: readonly ChannelState[] = ['available', 'rolling_out', 'halted'];

/** The wizard view plus the live releases, each mapped by `playReleaseSlot` (never a second table of states). */
export function buildPlayProductionView(context: PlayReleaseContext, meta: PlayWizardMeta): PlayProductionView {
  const labels = meta.versionLabels;
  const joined = joinReleases(productionReleases(context), context.productionSummaries);
  const live = joined
    .map((j) => ({ j, slot: playReleaseSlot(j, labels) }))
    .filter(({ slot }) => LIVE_STATES.includes(slot.state))
    .sort((a, b) => compareVersionCodes(b.j.maxVersionCode, a.j.maxVersionCode))
    .map(({ j, slot }): PlayLiveRelease => ({
      key: releaseKey(j),
      versionCodes: [...j.versionCodes],
      name: slot.version,
      build: slot.build,
      state: slot.state,
      rawState: slot.rawState,
      lifecycle: j.summary?.lifecycle ?? null,
      fraction: j.release?.userFraction ?? null,
      hint: slot.hint ?? null,
    }));
  return { ...buildPlayWizardView(context, meta), live };
}

/** Fresh release context (one edit) → production view. Throws GuardError for an unknown / non-Google app. */
export async function getPlayProduction(storeAppId: string): Promise<PlayProductionView> {
  const loaded = await loadStoreApp(storeAppId);
  if (loaded.app.store !== 'google') throw new GuardError('This is not a Google Play app');
  const context = await registry.google(loaded.account).getReleaseContext(loaded.app.storeRef);
  return buildPlayProductionView(context, {
    storeAppId: loaded.app.id,
    productId: loaded.product.id,
    productName: loaded.product.name,
    appName: loaded.app.name,
    packageName: loaded.app.storeRef,
    managedPublishing: loaded.app.managedPublishing,
    versionLabels: snapshotVersionLabels(loaded.app.id),
  });
}

/** Fresh release context (one edit) → wizard view. Throws GuardError for an unknown / non-Google app. */
export async function getPlayWizard(storeAppId: string): Promise<PlayWizardView> {
  const loaded = await loadStoreApp(storeAppId);
  if (loaded.app.store !== 'google') throw new GuardError('This is not a Google Play app');
  const context = await registry.google(loaded.account).getReleaseContext(loaded.app.storeRef);
  return buildPlayWizardView(context, {
    storeAppId: loaded.app.id,
    productId: loaded.product.id,
    productName: loaded.product.name,
    appName: loaded.app.name,
    packageName: loaded.app.storeRef,
    managedPublishing: loaded.app.managedPublishing,
    versionLabels: snapshotVersionLabels(loaded.app.id),
  });
}

// ── Mutations ────────────────────────────────────────────────────────────────────────────────────────────────

const target = (what: string) => (l: LoadedStoreApp) => `${l.product.name} · Play production ${what}`;

const STALE = 'The release changed since the page was loaded: reload the wizard';

/** C2 (screens.md §2): the typed token must equal the package name. Required when a release is superseded or completed. */
export function assertPackageConfirm(packageName: string, confirm: string | undefined): void {
  if (!z.literal(packageName).safeParse(confirm).success) throw new GuardError(`Type "${packageName}" exactly to confirm`);
}

/** Why a stage refuses a new release (the in-review message is the ADR-0013 text). */
function startRefusal(stage: PlayReleaseStage): string {
  switch (stage) {
    case 'in_review':
      return IN_REVIEW_MESSAGE;
    case 'approved_unpublished':
      return 'Approved, awaiting manual publish in Play Console';
    case 'not_sent':
      return 'Send the pending release for review in Play Console';
    default:
      return `A new release cannot be started now (${stage})`;
  }
}

/** 0.1–99.9 % → userFraction, rounded to Play's 0.1 % steps. */
export function percentToFraction(percent: number): number {
  return Math.round(percent * 10) / 1000;
}

export interface SubmitPlayReleaseInput {
  versionCode: string;
  releaseName?: string;
  /** plain text copied to every listing language; empty = reuse the build's existing notes */
  notes?: string;
  mode: 'full' | 'staged';
  /** staged only, 0.1–99.9 */
  percent?: number;
  /** releaseKeys of the releases the user saw in the dry-run and confirmed */
  expectSuperseded: string[];
  /** C2 token (the package name): required only when the fresh plan supersedes a release; otherwise ignored */
  confirm?: string | undefined;
}

/** Kept for the old route and flow tests; the one-step send is `sendPlayBuildToProduction`. */
export function submitPlayRelease(actor: Actor, storeAppId: string, input: SubmitPlayReleaseInput): Promise<PlayCommitResult> {
  return sendPlayBuildToProduction(actor, storeAppId, input);
}

/**
 * Start a production release (= commit = sent for review). Supersedes the pending release(s) as confirmed. Same
 * audited path as before (`google.release.submit`); the build must be eligible (`playSendEligibility`) and the typed
 * package name is required only when the fresh plan supersedes at least one release (ADR-0013), else C1.
 */
export async function sendPlayBuildToProduction(actor: Actor, storeAppId: string, input: SubmitPlayReleaseInput): Promise<PlayCommitResult> {
  const status = input.mode === 'full' ? 'completed' : 'inProgress';
  const fraction = input.mode === 'staged' && input.percent !== undefined ? percentToFraction(input.percent) : undefined;
  const intent: PromoteInput = {
    track: PRODUCTION,
    versionCode: input.versionCode,
    status,
    ...(fraction !== undefined ? { userFraction: fraction } : {}),
    ...(input.releaseName?.trim() ? { releaseName: input.releaseName.trim() } : {}),
    ...(input.notes?.trim() ? { notes: input.notes } : {}),
    expectSuperseded: [...input.expectSuperseded],
  };
  const params: Record<string, unknown> = {
    track: PRODUCTION,
    versionCode: input.versionCode,
    status,
    mode: input.mode,
    fraction,
    releaseName: intent.releaseName,
  };
  return runStoreAction({
    actor,
    storeAppId,
    store: 'google',
    action: 'google.release.submit',
    target: target(`release ${input.versionCode}`),
    params,
    check: async ({ loaded, store }) => {
      const context = await store.getReleaseContext(loaded.app.storeRef);
      const { stage } = freshStage(context);
      assertAllowed(allowedPlayActions(stage), 'startRelease', startRefusal(stage));
      const labels = snapshotVersionLabels(loaded.app.id);
      const candidate = playCandidates(
        { tracks: context.tracks, bundles: context.bundles, apks: context.apks, productionSummaries: context.productionSummaries },
        labels,
      ).find((c) => c.versionCode === input.versionCode);
      const ineligible = candidate ? playSendEligibility(candidate, productionReleases(context)) : null;
      if (ineligible) throw new GuardError(ineligible.text);
      // Same planner as the adapter, on the fresh read: an unknown build or a changed supersede list is refused here.
      const plan = planTrackUpdate(productionReleases(context), intent, planContext(context, false));
      const joined = joinReleases(productionReleases(context), context.productionSummaries);
      params.superseded = plan.superseded.map((r) => plannedView(r, joined, labels).description);
      if (plan.superseded.length > 0) assertPackageConfirm(loaded.app.storeRef, input.confirm);
    },
    run: ({ loaded, store }) => store.promote(loaded.app.storeRef, intent),
  });
}

const ROLLOUT_ACTION: Record<RolloutOp, PlayReleaseAction> = {
  set_fraction: 'setFraction',
  halt: 'halt',
  resume: 'resume',
  complete: 'complete',
};

export interface UpdatePlayRolloutInput {
  versionCodes: string[];
  op: RolloutOp;
  /** set_fraction (required) and resume (optional), 0.1–99.9 */
  percent?: number;
  /** complete only (C2): the package name */
  confirm?: string;
}

/** Increase %, halt, resume or complete the pending production rollout, only in the stages that allow it. */
export async function updatePlayRollout(actor: Actor, storeAppId: string, input: UpdatePlayRolloutInput): Promise<PlayCommitResult> {
  const fraction = input.percent !== undefined ? percentToFraction(input.percent) : undefined;
  const intent: RolloutInput = {
    track: PRODUCTION,
    versionCodes: [...input.versionCodes],
    op: input.op,
    ...(fraction !== undefined && (input.op === 'set_fraction' || input.op === 'resume') ? { userFraction: fraction } : {}),
  };
  const params: Record<string, unknown> = { track: PRODUCTION, versionCodes: intent.versionCodes, op: input.op, percent: input.percent };
  return runStoreAction({
    actor,
    storeAppId,
    store: 'google',
    action: 'google.release.rollout',
    target: target(`rollout ${input.op} ${releaseKey(intent)}`),
    params,
    check: async ({ loaded, store }) => {
      if (input.op === 'complete') assertPackageConfirm(loaded.app.storeRef, input.confirm);
      const context = await store.getReleaseContext(loaded.app.storeRef);
      const { stage, pending } = freshStage(context);
      assertAllowed(allowedPlayActions(stage), ROLLOUT_ACTION[input.op], rolloutRefusal(stage, input.op));
      if (!pending?.release || releaseKey(pending) !== releaseKey(intent)) throw new GuardError(STALE);
      params.from = pending.release.userFraction;
      params.to = input.op === 'complete' ? 1 : input.op === 'halt' ? pending.release.userFraction : (fraction ?? pending.release.userFraction);
      // Planner validation on the fresh read (increase only, resume needs a kept fraction, nothing dropped silently).
      planTrackUpdate(productionReleases(context), intent, planContext(context, false));
    },
    run: ({ loaded, store }) => store.updateRollout(loaded.app.storeRef, intent),
  });
}

function rolloutRefusal(stage: PlayReleaseStage, op: RolloutOp): string {
  if (stage === 'in_review') return IN_REVIEW_MESSAGE;
  if (op === 'resume' && stage === 'halted_no_fraction') return 'This release can only resume to 100 %: use Complete';
  if (op === 'halt') return 'Only an active staged rollout can be halted';
  return `This rollout change is not available now (${stage})`;
}
