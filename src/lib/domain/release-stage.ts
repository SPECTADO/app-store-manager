import type { AppleBetaGroup, AppleBuild, ApplePublicLinkPatch, AppleSubmission, AppleVersion } from '@/lib/stores/apple/types';
import type { PlayReleaseSummary, PlayTrackRelease } from '@/lib/stores/google/types';
import type {
  AppleReleaseAction,
  ApplePendingStage,
  AppleStage,
  PlayReleaseAction,
  PlayReleaseStage,
  TestFlightBuildAction,
} from './types';
import { effectiveExternalState } from './channels';

/**
 * Release stages and action guards (domain-model.md §5), plus the state primitives the classifiers share
 * (effective Apple version state, version order, Play release/summary join). Pure: no I/O, no clock.
 */

// ── Apple version state ────────────────────────────────────────────────────────────────────────────────────

/** Deprecated appStoreState names mapped to appVersionState (domain-model.md §3; equivalence UNCONFIRMED). */
const LEGACY_STATE_MAP: Readonly<Record<string, string>> = {
  READY_FOR_SALE: 'READY_FOR_DISTRIBUTION',
  PREORDER_READY_FOR_SALE: 'READY_FOR_DISTRIBUTION',
  PROCESSING_FOR_APP_STORE: 'PROCESSING_FOR_DISTRIBUTION',
};

/** `appVersionState`, else the mapped deprecated `appStoreState`; other names pass through unchanged. */
export function appleVersionState(appVersionState: string | null | undefined, appStoreState: string | null | undefined): string {
  const raw = appVersionState || appStoreState;
  if (!raw) return 'UNKNOWN';
  return LEGACY_STATE_MAP[raw] ?? raw;
}

/** Effective state of a normalized version (tolerates an adapter that left `state` empty or legacy-named). */
export function versionState(v: AppleVersion): string {
  return appleVersionState(v.state, v.legacyState);
}

/** The store state that drove the mapping, for display. */
export function rawVersionState(v: AppleVersion): string {
  return v.state || v.legacyState || 'UNKNOWN';
}

export const RFD = 'READY_FOR_DISTRIBUTION';
export const REPLACED = 'REPLACED_WITH_NEW_VERSION';

export function isoTime(iso: string | null | undefined): number {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(t) ? 0 : t;
}

/** Newest first by createdDate (the API documents no order). Stable for equal dates. */
export function sortVersions(versions: readonly AppleVersion[]): AppleVersion[] {
  return [...versions].sort((a, b) => isoTime(b.createdDate) - isoTime(a.createdDate));
}

/** Newest READY_FOR_DISTRIBUTION version. */
export function liveVersion(versions: readonly AppleVersion[]): AppleVersion | null {
  return sortVersions(versions).find((v) => versionState(v) === RFD) ?? null;
}

/** Newest version that is neither live nor REPLACED_WITH_NEW_VERSION (domain-model.md §5.1). */
export function pendingVersion(versions: readonly AppleVersion[]): AppleVersion | null {
  return sortVersions(versions).find((v) => ![RFD, REPLACED].includes(versionState(v))) ?? null;
}

// ── Apple stage (§5.1) ─────────────────────────────────────────────────────────────────────────────────────

export const OPEN_SUBMISSION_STATES: readonly string[] = [
  'READY_FOR_REVIEW',
  'WAITING_FOR_REVIEW',
  'IN_REVIEW',
  'UNRESOLVED_ISSUES',
  'CANCELING',
  'COMPLETING',
];
const SETTLING_SUBMISSION_STATES: readonly string[] = ['CANCELING', 'COMPLETING'];
const IN_REVIEW_VERSION_STATES: readonly string[] = ['WAITING_FOR_REVIEW', 'IN_REVIEW', 'WAITING_FOR_EXPORT_COMPLIANCE'];
const RELEASING_VERSION_STATES: readonly string[] = ['PENDING_APPLE_RELEASE', 'PROCESSING_FOR_DISTRIBUTION'];
const DRAFT_VERSION_STATES: readonly string[] = ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED'];
export const REJECTED_VERSION_STATES: readonly string[] = ['REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY'];

export interface AppleStageInput {
  versions: readonly AppleVersion[];
  /** review submissions from the release context; [] for the snapshot (sync reads none) */
  submissions: readonly AppleSubmission[];
}

export interface AppleStageDetail extends AppleStage {
  /** the version `pending` describes */
  version: AppleVersion | null;
  /** the open submission holding that version (or the settling one) */
  submission: AppleSubmission | null;
  /** the newest READY_FOR_DISTRIBUTION version (its phased state is `rollout`) */
  live: AppleVersion | null;
}

function holdsVersion(s: AppleSubmission, versionId: string): boolean {
  return s.versionId === versionId || s.items.some((i) => i.versionId === versionId);
}

/**
 * `pending` = null when the pending version is in a state the table does not cover (legacy removed-from-sale,
 * an unknown new enum value): no action is offered; the UI shows the raw state and the App Store Connect link.
 */
function pendingStage(version: AppleVersion | null, submission: AppleSubmission | null): ApplePendingStage | null {
  if (!version) return 'none';
  const st = versionState(version);
  // An UNRESOLVED_ISSUES submission blocks submitForReview whatever the version reads (also after an edit).
  if (submission?.state === 'UNRESOLVED_ISSUES') return 'unresolved';
  if (IN_REVIEW_VERSION_STATES.includes(st)) return 'in_review';
  if (st === 'READY_FOR_REVIEW' || submission?.state === 'READY_FOR_REVIEW') return 'ready_for_review';
  if (st === 'PENDING_DEVELOPER_RELEASE') return 'awaiting_release';
  if (RELEASING_VERSION_STATES.includes(st)) return 'releasing';
  if (DRAFT_VERSION_STATES.includes(st)) return 'draft';
  // REJECTED-like with no open submission (state after a cancel is UNCONFIRMED): editable again. Still held by a
  // WAITING_FOR_REVIEW / IN_REVIEW submission (the version state lags a resolveAndResubmit): under review.
  if (REJECTED_VERSION_STATES.includes(st)) return submission ? 'in_review' : 'draft';
  // ACCEPTED only exists inside a partially accepted (UNRESOLVED_ISSUES) submission.
  if (st === 'ACCEPTED') return 'unresolved';
  return null;
}

export function deriveAppleStage(input: AppleStageInput): AppleStageDetail {
  const live = liveVersion(input.versions);
  const rollout = live?.phased?.state ?? null;
  const version = pendingVersion(input.versions);
  const open = input.submissions.filter((s) => OPEN_SUBMISSION_STATES.includes(s.state));
  // Checked first: during a cancel the version may still read WAITING_FOR_REVIEW, or already read as a draft.
  const settling = open.find((s) => SETTLING_SUBMISSION_STATES.includes(s.state));
  if (settling) return { pending: 'settling', rollout, version, submission: settling, live };
  const submission = version ? (open.find((s) => holdsVersion(s, version.id)) ?? null) : null;
  return { pending: pendingStage(version, submission), rollout, version, submission, live };
}

/** Allowed release actions (domain-model.md §5.1). Gates the UI and is re-checked in services on fresh data. */
export function allowedAppleActions(d: AppleStageDetail): AppleReleaseAction[] {
  const out: AppleReleaseAction[] = [];
  const hasBuild = d.version?.build != null;
  switch (d.pending) {
    case 'none':
      out.push('saveDraft', 'sendToReview');
      break;
    case 'draft':
    case 'ready_for_review':
      out.push('saveDraft');
      if (hasBuild) out.push('submitForReview');
      out.push('sendToReview');
      break;
    case 'in_review':
      out.push('cancelReview');
      break;
    case 'unresolved':
      out.push('saveDraft', 'resolveAndResubmit', 'removeSubmissionItem', 'cancelReview');
      break;
    case 'awaiting_release': {
      out.push('releaseVersion');
      const phased = d.version?.phased ?? null;
      if (!phased) out.push('enablePhased');
      else if (phased.state === 'INACTIVE') out.push('disablePhased');
      break;
    }
    case 'settling':
    case 'releasing':
    case null:
      break;
  }
  if (d.rollout === 'ACTIVE') out.push('pausePhased', 'completePhased');
  if (d.rollout === 'PAUSED') out.push('resumePhased', 'completePhased');
  return out;
}

export function isAppleActionAllowed(d: AppleStageDetail, action: AppleReleaseAction): boolean {
  return allowedAppleActions(d).includes(action);
}

/** Why the one-step send (`sendToReview`) is not offered at this stage (design v2-rework §3.5); null = allowed. */
export function sendToReviewRefusal(stage: AppleStageDetail): string | null {
  switch (stage.pending) {
    case 'none':
    case 'draft':
    case 'ready_for_review':
      return null;
    case 'settling':
      return 'The previous submission is still settling';
    case 'in_review':
      return 'A version is in review: cancel it first';
    case 'unresolved':
      return 'Resolve the rejected items first';
    case 'awaiting_release':
      return `Version ${stage.version?.versionString ?? ''} is approved: release it first`;
    case 'releasing':
      return 'A version is going live';
    case null:
      return 'Unknown state: use App Store Connect';
  }
}

export type AppleSendIneligible =
  | 'expired'
  | 'processing'
  | 'invalid'
  | 'internal_only'
  | 'no_marketing_version'
  | 'used_by_version'
  | 'version_already_used';

/** States in which a version still takes a build (and whose version string is not "used"). */
const REUSABLE_VERSION_STATES: readonly string[] = [
  'PREPARE_FOR_SUBMISSION',
  'DEVELOPER_REJECTED',
  'READY_FOR_REVIEW',
  ...REJECTED_VERSION_STATES,
];

/**
 * Whether a build can go through the one-step send; first match wins. The version string of the send is always
 * `build.marketingVersion`. A version number lower than the live one is not detected (Apple's error is shown).
 */
export function appleSendEligibility(
  build: AppleBuild,
  versions: readonly AppleVersion[],
): { reason: AppleSendIneligible; text: string } | null {
  if (build.expired) return { reason: 'expired', text: 'Expired' };
  if (build.processingState === 'PROCESSING') return { reason: 'processing', text: 'Still processing' };
  if (build.processingState !== 'VALID') return { reason: 'invalid', text: 'Invalid binary' };
  if (build.audience === 'INTERNAL_ONLY') return { reason: 'internal_only', text: 'Internal-only build' };
  if (!build.marketingVersion) return { reason: 'no_marketing_version', text: 'The build reports no version' };
  const holder = versions.find((v) => v.build?.id === build.id && !REUSABLE_VERSION_STATES.includes(versionState(v)));
  if (holder) return { reason: 'used_by_version', text: `Used by version ${holder.versionString}` };
  const used = versions.find((v) => v.versionString === build.marketingVersion && !REUSABLE_VERSION_STATES.includes(versionState(v)));
  if (used) {
    return {
      reason: 'version_already_used',
      text: `Version ${used.versionString} was already used: upload a build with a new version number`,
    };
  }
  return null;
}

/** removeSubmissionItem targets exactly one REJECTED item of the submission. */
export function canRemoveSubmissionItem(submission: AppleSubmission | null, itemId: string): boolean {
  return submission?.items.some((i) => i.id === itemId && i.state === 'REJECTED') ?? false;
}

// ── Play release join and phase (§4.2) ─────────────────────────────────────────────────────────────────────

/** Numeric versionCode order (ties broken as text). */
export function compareVersionCodes(a: string, b: string): number {
  return Number(a) - Number(b) || a.localeCompare(b);
}

export function maxVersionCode(codes: readonly string[]): string {
  return [...codes].sort(compareVersionCodes).at(-1) ?? '';
}

export interface JoinedRelease {
  release: PlayTrackRelease | null;
  summary: PlayReleaseSummary | null;
  versionCodes: string[];
  maxVersionCode: string;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const sb = new Set(b);
  return new Set(a).size === sb.size && a.every((x) => sb.has(x));
}

/**
 * Joins track releases with the `releases.list` summaries of the same track (join semantics UNCONFIRMED):
 * equal versionCode sets first, then any intersection, then `releaseName == name`. Each summary joins at most one
 * release; unmatched summaries become summary-only entries. `summaries` null = not fetched or failed.
 */
export function joinReleases(
  releases: readonly PlayTrackRelease[],
  summaries: readonly PlayReleaseSummary[] | null,
): JoinedRelease[] {
  const pool = [...(summaries ?? [])];
  const matched: (PlayReleaseSummary | null)[] = releases.map(() => null);
  const passes: ((r: PlayTrackRelease, s: PlayReleaseSummary) => boolean)[] = [
    (r, s) => sameSet(r.versionCodes, s.versionCodes),
    (r, s) => r.versionCodes.some((vc) => s.versionCodes.includes(vc)),
    (r, s) => r.name !== null && r.name === s.releaseName,
  ];
  for (const pass of passes) {
    releases.forEach((r, i) => {
      if (matched[i]) return;
      const at = pool.findIndex((s) => pass(r, s));
      if (at >= 0) matched[i] = pool.splice(at, 1)[0] ?? null;
    });
  }
  const joined: JoinedRelease[] = releases.map((r, i) => ({
    release: r,
    summary: matched[i] ?? null,
    versionCodes: [...r.versionCodes],
    maxVersionCode: maxVersionCode(r.versionCodes),
  }));
  for (const s of pool) {
    joined.push({ release: null, summary: s, versionCodes: [...s.versionCodes], maxVersionCode: maxVersionCode(s.versionCodes) });
  }
  return joined;
}

export type PlayPhase =
  | 'draft'
  | 'not_sent'
  | 'in_review'
  | 'approved_unpublished'
  | 'not_approved'
  | 'completed'
  | 'inProgress'
  | 'halted'
  | 'unknown';

/** S.lifecycle, or R.status when there is no summary (domain-model.md §4.2 table). */
export function playPhase(j: JoinedRelease): PlayPhase {
  const lc = j.summary?.lifecycle;
  const st = j.release?.status;
  if (lc === 'DRAFT' || st === 'draft') return 'draft';
  if (lc === 'NOT_SENT_FOR_REVIEW') return 'not_sent';
  if (lc === 'IN_REVIEW') return 'in_review';
  if (lc === 'APPROVED_NOT_PUBLISHED') return 'approved_unpublished';
  if (lc === 'NOT_APPROVED') return 'not_approved';
  if (lc !== undefined && lc !== 'PUBLISHED') return 'unknown';
  if (st === undefined || st === 'completed') return 'completed'; // a PUBLISHED summary with no track release
  if (st === 'inProgress' || st === 'halted') return st;
  return 'unknown';
}

/** e.g. 'inProgress/PUBLISHED', 'completed' (no summary), 'IN_REVIEW' (summary only). */
export function playRawState(j: JoinedRelease): string {
  return [j.release?.status, j.summary?.lifecycle].filter((x): x is NonNullable<typeof x> => Boolean(x)).join('/');
}

// ── Google stage (§5.2) ────────────────────────────────────────────────────────────────────────────────────

export interface PlayStageInput {
  /** production track releases (edit read-back) */
  releases: readonly PlayTrackRelease[];
  /** production `releases.list`; null when unavailable (then only R.status is used) */
  summaries: readonly PlayReleaseSummary[] | null;
}

export interface PlayStageDetail {
  stage: PlayReleaseStage;
  /** the pending release the stage describes (null for idle) */
  pending: JoinedRelease | null;
}

/**
 * "Pending" = the highest-versionCode production release that is not yet fully live. Any IN_REVIEW release wins.
 * Releases in an unknown state (UNSPECIFIED, statusUnspecified) are not treated as pending: the classifier already
 * flags them as needs_action, and a new release would list them as superseded in the dry-run.
 */
export function derivePlayStage(input: PlayStageInput): PlayStageDetail {
  const joined = joinReleases(input.releases, input.summaries);
  const inReview = joined.find((j) => playPhase(j) === 'in_review');
  if (inReview) return { stage: 'in_review', pending: inReview };
  const pending = joined
    .filter((j) => !['completed', 'unknown'].includes(playPhase(j)))
    .sort((a, b) => compareVersionCodes(b.maxVersionCode, a.maxVersionCode))[0];
  if (!pending) return { stage: 'idle', pending: null };
  const phase = playPhase(pending);
  const stage: PlayReleaseStage =
    phase === 'draft'
      ? 'draft'
      : phase === 'not_sent'
        ? 'not_sent'
        : phase === 'approved_unpublished'
          ? 'approved_unpublished'
          : phase === 'not_approved'
            ? 'rejected'
            : phase === 'inProgress'
              ? 'rolling_out'
              : pending.release?.userFraction != null
                ? 'halted'
                : 'halted_no_fraction';
  return { stage, pending };
}

const PLAY_ACTIONS: Readonly<Record<PlayReleaseStage, readonly PlayReleaseAction[]>> = {
  idle: ['startRelease'],
  draft: ['startRelease'],
  in_review: [],
  not_sent: [],
  approved_unpublished: [],
  rejected: ['startRelease'],
  rolling_out: ['setFraction', 'halt', 'complete', 'startRelease'],
  halted: ['resume', 'complete', 'startRelease'],
  // `complete` is labelled "Resume to 100 %" here: Play resumes a halted-from-completed release only to completed.
  halted_no_fraction: ['complete', 'startRelease'],
};

export function allowedPlayActions(stage: PlayReleaseStage): PlayReleaseAction[] {
  return [...PLAY_ACTIONS[stage]];
}

export function isPlayActionAllowed(stage: PlayReleaseStage, action: PlayReleaseAction): boolean {
  return PLAY_ACTIONS[stage].includes(action);
}

// ── TestFlight build guards (§5.3) ─────────────────────────────────────────────────────────────────────────

export interface BuildActionContext {
  /** all beta groups of the app (to tell external from internal membership) */
  groups: readonly AppleBetaGroup[];
  /** blockers of the adapter's betaReviewPrecheck; undefined = precheck not run yet (not checked) */
  precheckBlockers?: readonly string[];
}

const MISSING_EXPORT_COMPLIANCE = 'MISSING_EXPORT_COMPLIANCE';

/**
 * Allowed TestFlight actions for a build, optionally relative to one group. Tester add / remove are group-level,
 * not build actions (the internal-group `findAscUser` precheck runs in the service).
 */
export function allowedBuildActions(
  build: AppleBuild,
  group: AppleBetaGroup | null,
  ctx: BuildActionContext,
): TestFlightBuildAction[] {
  const out: TestFlightBuildAction[] = [];
  if (group) {
    const inGroup = build.groupIds.includes(group.id);
    const usable = build.processingState === 'VALID' && !build.expired;
    const internalOnlyToExternal = build.audience === 'INTERNAL_ONLY' && !group.isInternal;
    if (usable && !inGroup && !group.hasAccessToAllBuilds && !internalOnlyToExternal) out.push('addBuildToGroup');
    if (inGroup && !group.hasAccessToAllBuilds) out.push('removeBuildFromGroup');
  }
  const inExternal = ctx.groups.some((g) => !g.isInternal && build.groupIds.includes(g.id));
  const noBlockers = (ctx.precheckBlockers?.length ?? 0) === 0;
  if (inExternal && build.externalState === 'READY_FOR_BETA_SUBMISSION' && noBlockers) out.push('submitBetaReview');
  if (build.internalState === MISSING_EXPORT_COMPLIANCE || build.externalState === MISSING_EXPORT_COMPLIANCE) {
    out.push('declareEncryption');
  }
  return out;
}

// ── Channel guards (design v2-rework §3.5) ─────────────────────────────────────────────────────────────────

const IN_BETA_REVIEW: readonly string[] = ['WAITING_FOR_BETA_REVIEW', 'IN_BETA_REVIEW'];

/**
 * An external group needs a Beta App Review for this build: the build is READY_FOR_BETA_SUBMISSION and no review is
 * running (the same allow-list as `submitBetaReview` in `allowedBuildActions`). A rejected build is never resubmitted.
 */
export function needsBetaReview(build: AppleBuild, group: AppleBetaGroup): boolean {
  if (group.isInternal || build.externalState !== 'READY_FOR_BETA_SUBMISSION') return false;
  return !(build.betaReview && ['WAITING_FOR_REVIEW', 'IN_REVIEW'].includes(build.betaReview.state));
}

/** Why a build cannot be sent to a group (adding it, plus the review it needs); null = allowed. */
export function groupSendRefusal(build: AppleBuild, group: AppleBetaGroup, siblings: readonly AppleBuild[] = []): string | null {
  if (group.hasAccessToAllBuilds) return 'This group receives all builds automatically';
  if (build.groupIds.includes(group.id)) return 'The build is already in this group';
  if (build.audience === 'INTERNAL_ONLY' && !group.isInternal) {
    return 'This build is for internal testing only and cannot be added to an external group';
  }
  if (build.processingState !== 'VALID' || build.expired) {
    return 'The build is expired or not processed yet, so it cannot be added to a group';
  }
  if (group.isInternal) return null;
  const external = effectiveExternalState(build);
  if (external === 'BETA_REJECTED') return 'Rejected in Beta App Review';
  if (external === MISSING_EXPORT_COMPLIANCE || build.internalState === MISSING_EXPORT_COMPLIANCE) {
    return 'Declare export compliance first';
  }
  if (external === 'PROCESSING_EXCEPTION') return 'Processing exception';
  if (needsBetaReview(build, group)) {
    const other = siblings.find(
      (s) =>
        s.id !== build.id &&
        s.marketingVersion !== null &&
        s.marketingVersion === build.marketingVersion &&
        IN_BETA_REVIEW.includes(effectiveExternalState(s) ?? ''),
    );
    if (other) return `Build ${other.number} of version ${other.marketingVersion} is already in Beta App Review`;
  }
  return null;
}

/** Why a public-link patch is refused; null = allowed. */
export function publicLinkRefusal(group: AppleBetaGroup, patch: ApplePublicLinkPatch): string | null {
  if (group.isInternal) return 'Internal groups have no public link';
  const invalid = (n: number | null | undefined) => n == null || !Number.isInteger(n) || n < 1 || n > 10000;
  const limit = patch.limit !== undefined ? patch.limit : group.publicLinkLimit;
  const limitOn = patch.limitEnabled ?? group.publicLinkLimitEnabled;
  if (patch.limit != null && invalid(patch.limit)) return 'The limit must be 1 to 10,000';
  if (limitOn && invalid(limit)) return 'The limit must be 1 to 10,000';
  return null;
}
