import type { AppleAppState, AppleBetaGroup, AppleBuild, AppleVersion } from '@/lib/stores/apple/types';
import { PHASED_PREVIOUS_HINT, appleChannels } from './channels';
import { finalizeEntries } from './dashboard';
import { REJECTED_VERSION_STATES, REPLACED, RFD, deriveAppleStage, isoTime, rawVersionState, sortVersions, versionState } from './release-stage';
import { SNAPSHOT_SCHEMA, type Bucket, type SnapshotEntry, type SnapshotEntryRefs, type StoreSnapshot } from './types';

/** Apple classification (domain-model.md §3, exact). Pure. */

export interface ClassifyContext {
  /** the store_apps row (only its id is used) */
  app: { id: string };
  /** ms epoch of the read (becomes `fetchedAt`) */
  now: number;
  durationMs?: number;
  /** the previous snapshot of this app (Google carries `versionLabels` forward; nothing else is read) */
  prev?: Pick<StoreSnapshot, 'google'> | null;
}

// ── §3.1 / §3.2 versions ───────────────────────────────────────────────────────────────────────────────────

interface VersionRow {
  /** one entry per row: only the newest version of a row is emitted */
  row: string;
  bucket: Bucket | 'draft';
  hint?: string;
}

const REJECTED_HINT = 'Rejected: see Resolution Center in App Store Connect, then resolve in the release wizard';
export { PHASED_PREVIOUS_HINT };

/** Row of §3.1 for a non-live state (RFD / REPLACED are handled by §3.2). */
export function appleVersionRow(state: string): VersionRow {
  switch (state) {
    case 'WAITING_FOR_REVIEW':
    case 'IN_REVIEW':
      return { row: 'review', bucket: 'pending_review' };
    case 'WAITING_FOR_EXPORT_COMPLIANCE':
      return { row: state, bucket: 'pending_review', hint: 'Export compliance review' };
    case 'PENDING_APPLE_RELEASE':
      return { row: state, bucket: 'pending_review', hint: 'Held until the matching OS release' };
    case 'PROCESSING_FOR_DISTRIBUTION':
      return { row: state, bucket: 'pending_review', hint: 'Going live (up to 24 h)' };
    case 'READY_FOR_REVIEW':
      return { row: state, bucket: 'needs_action', hint: 'Assembled, not submitted' };
    case 'PENDING_DEVELOPER_RELEASE':
      return { row: state, bucket: 'needs_action', hint: 'Approved: release when ready' };
    case 'ACCEPTED':
      return {
        row: state,
        bucket: 'needs_action',
        hint: 'Partially accepted: another item in the submission was rejected. Resolve or remove it.',
      };
    case 'DEVELOPER_REJECTED':
      return { row: state, bucket: 'needs_action', hint: 'Removed from review by developer' };
    case 'PREPARE_FOR_SUBMISSION':
      return { row: state, bucket: 'draft' };
    case 'DEVELOPER_REMOVED_FROM_SALE':
    case 'REMOVED_FROM_SALE':
      return { row: 'removed', bucket: 'needs_action', hint: 'Removed from sale' };
    case 'PENDING_CONTRACT':
      return { row: state, bucket: 'needs_action', hint: 'Pending contract' };
    default:
      if (REJECTED_VERSION_STATES.includes(state)) return { row: 'rejected', bucket: 'rejected', hint: REJECTED_HINT };
      return { row: 'unknown', bucket: 'needs_action', hint: `Unknown state ${state}` };
  }
}

function versionEntry(v: AppleVersion, bucket: Bucket | 'draft', extra: Partial<SnapshotEntry> = {}): SnapshotEntry {
  const refs: SnapshotEntryRefs = { versionId: v.id };
  if (v.build) refs.buildId = v.build.id;
  if (v.phased) refs.phasedId = v.phased.id;
  return {
    bucket,
    key: `asv:${v.id}`,
    label: v.build ? `${v.versionString} (${v.build.number})` : v.versionString,
    version: v.versionString,
    build: v.build?.number ?? null,
    rawState: rawVersionState(v),
    since: v.createdDate,
    refs,
    ...extra,
  };
}

export function appleVersionEntries(versions: readonly AppleVersion[]): SnapshotEntry[] {
  const sorted = sortVersions(versions);
  const out: SnapshotEntry[] = [];

  // §3.2: the newest READY_FOR_DISTRIBUTION version and its phased release
  const liveIdx = sorted.findIndex((v) => versionState(v) === RFD);
  const live = sorted[liveIdx];
  if (live) {
    const ph = live.phased;
    if (ph && (ph.state === 'ACTIVE' || ph.state === 'PAUSED')) {
      out.push(
        versionEntry(live, 'live', {
          liveRole: 'rolling_out',
          rollout: { kind: 'phased', state: ph.state, day: ph.day, pauseDays: ph.totalPauseDuration },
        }),
      );
      // Which state Apple reports for the previous version during a phase is UNCONFIRMED: accept both.
      const older = sorted.slice(liveIdx + 1);
      const previous = older.find((v) => versionState(v) === RFD) ?? older.find((v) => versionState(v) === REPLACED);
      if (previous) out.push(versionEntry(previous, 'live', { liveRole: 'current', hint: PHASED_PREVIOUS_HINT }));
      if (ph.state === 'PAUSED') {
        out.push(versionEntry(live, 'needs_action', { hint: `Phased release paused (day ${ph.day ?? '?'})` }));
      }
    } else {
      out.push(versionEntry(live, 'live', { liveRole: 'current' }));
    }
  }

  // §3.1: every other state, newest version per row only
  const seenRows = new Set<string>();
  for (const v of sorted) {
    const state = versionState(v);
    if (state === RFD || state === REPLACED) continue;
    const row = appleVersionRow(state);
    if (seenRows.has(row.row)) continue;
    seenRows.add(row.row);
    let hint = row.hint;
    if (state === 'PENDING_DEVELOPER_RELEASE' && v.phased?.state === 'INACTIVE') hint = `${hint}. Phased release armed`;
    out.push(versionEntry(v, row.bucket, hint ? { hint } : {}));
  }
  return out;
}

// ── §3.3 TestFlight builds ─────────────────────────────────────────────────────────────────────────────────

const PUBLIC_EXTERNAL_STATES: readonly string[] = ['IN_BETA_TESTING', 'READY_FOR_BETA_TESTING', 'BETA_APPROVED'];
const PRIVATE_INTERNAL_STATES: readonly string[] = ['IN_BETA_TESTING', 'READY_FOR_BETA_TESTING'];
const BETA_REVIEW_EXTERNAL_STATES: readonly string[] = ['WAITING_FOR_BETA_REVIEW', 'IN_BETA_REVIEW'];
const BETA_REVIEW_STATES: readonly string[] = ['WAITING_FOR_REVIEW', 'IN_REVIEW'];

/** VALID, unexpired builds, newest first by uploadedDate (platform IOS is filtered by the adapter). */
export function consideredBuilds(builds: readonly AppleBuild[]): AppleBuild[] {
  return builds
    .filter((b) => b.processingState === 'VALID' && !b.expired)
    .sort((a, b) => isoTime(b.uploadedDate) - isoTime(a.uploadedDate));
}

export function externalGroupsOf(b: AppleBuild, groups: readonly AppleBetaGroup[]): AppleBetaGroup[] {
  return groups.filter((g) => !g.isInternal && b.groupIds.includes(g.id));
}

/**
 * Internal groups the build is in: listed in `groupIds`, or (mitigation, include behaviour UNCONFIRMED) an internal
 * group with `hasAccessToAllBuilds` while the build's internalState is READY_FOR_BETA_TESTING / IN_BETA_TESTING.
 */
export function internalGroupsOf(b: AppleBuild, groups: readonly AppleBetaGroup[]): AppleBetaGroup[] {
  return groups.filter(
    (g) =>
      g.isInternal &&
      (b.groupIds.includes(g.id) ||
        (g.hasAccessToAllBuilds && b.internalState !== null && PRIVATE_INTERNAL_STATES.includes(b.internalState))),
  );
}

function groupNames(groups: readonly AppleBetaGroup[]): string {
  return groups.map((g) => (g.hasAccessToAllBuilds ? `${g.name} (all builds)` : g.name)).join(', ');
}

/**
 * The group whose channel page manages the build (the attention chip links there): an external group that holds
 * it first (Beta App Review and the public audience live there), else an internal one. Undefined = in no group.
 */
function managingGroupId(b: AppleBuild, groups: readonly AppleBetaGroup[]): string | undefined {
  return (externalGroupsOf(b, groups)[0] ?? internalGroupsOf(b, groups)[0])?.id;
}

function buildEntry(
  b: AppleBuild,
  bucket: Bucket,
  rawState: string,
  extra: Partial<SnapshotEntry> & { group?: AppleBetaGroup | undefined; groups?: readonly AppleBetaGroup[] } = {},
): SnapshotEntry {
  const { group, groups, ...rest } = extra;
  const groupId = group?.id ?? (groups ? managingGroupId(b, groups) : undefined);
  return {
    bucket,
    key: `build:${b.id}`,
    label: b.marketingVersion ? `${b.marketingVersion} (${b.number})` : `Build ${b.number}`,
    version: b.marketingVersion,
    build: b.number,
    rawState,
    since: b.uploadedDate,
    refs: groupId ? { buildId: b.id, groupId } : { buildId: b.id },
    ...rest,
  };
}

function eitherState(b: AppleBuild, state: string): boolean {
  return b.internalState === state || b.externalState === state;
}

export function appleBuildEntries(builds: readonly AppleBuild[], groups: readonly AppleBetaGroup[]): SnapshotEntry[] {
  const list = consideredBuilds(builds);
  const out: SnapshotEntry[] = [];
  const newerThan = (b: AppleBuild, ref: AppleBuild | undefined) => !ref || isoTime(b.uploadedDate) > isoTime(ref.uploadedDate);

  const pub = list.find(
    (b) => externalGroupsOf(b, groups).length > 0 && b.externalState !== null && PUBLIC_EXTERNAL_STATES.includes(b.externalState),
  );
  if (pub) {
    out.push(buildEntry(pub, 'public_testing', pub.externalState ?? '', { channel: groupNames(externalGroupsOf(pub, groups)), groups }));
  }

  const priv = list.find(
    (b) => internalGroupsOf(b, groups).length > 0 && b.internalState !== null && PRIVATE_INTERNAL_STATES.includes(b.internalState),
  );
  if (priv) {
    out.push(
      buildEntry(priv, 'private_testing', priv.internalState ?? '', {
        channel: groupNames(internalGroupsOf(priv, groups)),
        group: internalGroupsOf(priv, groups)[0],
      }),
    );
  }

  const review = list.find(
    (b) =>
      (b.externalState !== null && BETA_REVIEW_EXTERNAL_STATES.includes(b.externalState)) ||
      (b.betaReview !== null && BETA_REVIEW_STATES.includes(b.betaReview.state)),
  );
  if (review) {
    const raw =
      review.externalState !== null && BETA_REVIEW_EXTERNAL_STATES.includes(review.externalState)
        ? review.externalState
        : (review.betaReview?.state ?? '');
    out.push(
      buildEntry(review, 'pending_review', raw, {
        hint: 'Beta App Review',
        since: review.betaReview?.submittedDate ?? review.uploadedDate,
        groups,
      }),
    );
  }

  const rejected = list.find((b) => b.externalState === 'BETA_REJECTED' || b.betaReview?.state === 'REJECTED');
  if (rejected && newerThan(rejected, pub)) {
    const raw = rejected.externalState === 'BETA_REJECTED' ? 'BETA_REJECTED' : 'REJECTED';
    out.push(
      buildEntry(rejected, 'rejected', raw, {
        hint: 'Beta App Review rejected',
        since: rejected.betaReview?.submittedDate ?? rejected.uploadedDate,
        groups,
      }),
    );
  }

  const mec = list.find((b) => eitherState(b, 'MISSING_EXPORT_COMPLIANCE'));
  if (mec) out.push(buildEntry(mec, 'needs_action', 'MISSING_EXPORT_COMPLIANCE', { hint: 'Missing export compliance', groups }));

  const ready = list.find((b) => externalGroupsOf(b, groups).length > 0 && b.externalState === 'READY_FOR_BETA_SUBMISSION');
  if (ready && newerThan(ready, pub)) {
    out.push(
      buildEntry(ready, 'needs_action', 'READY_FOR_BETA_SUBMISSION', {
        hint: 'Ready to submit for beta review',
        channel: groupNames(externalGroupsOf(ready, groups)),
        groups,
      }),
    );
  }

  const exception = list.find((b) => eitherState(b, 'PROCESSING_EXCEPTION'));
  if (exception) out.push(buildEntry(exception, 'needs_action', 'PROCESSING_EXCEPTION', { hint: 'Processing exception', groups }));

  const exportReview = list.find((b) => eitherState(b, 'IN_EXPORT_COMPLIANCE_REVIEW'));
  if (exportReview) {
    out.push(buildEntry(exportReview, 'pending_review', 'IN_EXPORT_COMPLIANCE_REVIEW', { hint: 'Export compliance review', groups }));
  }
  return out;
}

// ── Snapshot ───────────────────────────────────────────────────────────────────────────────────────────────

export function appleEntries(state: Pick<AppleAppState, 'versions' | 'builds' | 'groups'>): SnapshotEntry[] {
  return finalizeEntries([...appleVersionEntries(state.versions), ...appleBuildEntries(state.builds, state.groups)]);
}

/**
 * Normalized Apple state → StoreSnapshot. The stage is computed without submissions (sync reads none); the wizard
 * re-derives the full stage from its fresh release context.
 */
export function classifyApple(state: AppleAppState, ctx: ClassifyContext): StoreSnapshot {
  const stage = deriveAppleStage({ versions: state.versions, submissions: [] });
  return {
    schema: SNAPSHOT_SCHEMA,
    store: 'apple',
    storeAppId: ctx.app.id,
    appRef: state.appId,
    fetchedAt: new Date(ctx.now).toISOString(),
    durationMs: ctx.durationMs ?? 0,
    entries: appleEntries(state),
    stage: { apple: { pending: stage.pending, rollout: stage.rollout } },
    apple: { versions: state.versions, builds: state.builds, groups: state.groups, rateLimit: state.rateLimit },
    channels: appleChannels(state),
  };
}
