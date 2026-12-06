import type { AppleBetaGroup, AppleBuildInventory, AppleInventoryBuild, AppleVersion } from '@/lib/stores/apple/types';
import type { PlayBuildInventory } from '@/lib/stores/google/types';
import { effectiveExternalState } from './channels';
import { playCandidates, type PlayCandidatePlacement } from './play-candidates';
import { isoTime, RFD, REPLACED, sortVersions, versionState } from './release-stage';

/**
 * Build usage and the expire guard (design v2-rework §3.4 / §3.5). Pure: no I/O, no clock. Expiry is irreversible,
 * so every classification here fails closed: an unknown version state protects the build.
 */

export type BuildListState = 'processing' | 'valid' | 'invalid' | 'failed' | 'expired';
export type VersionRole = 'live' | 'in_review' | 'approved' | 'editable' | 'past' | 'unknown';

const ROLE_BY_STATE: Readonly<Record<string, VersionRole>> = {
  READY_FOR_DISTRIBUTION: 'live',
  REMOVED_FROM_SALE: 'live',
  DEVELOPER_REMOVED_FROM_SALE: 'live',
  WAITING_FOR_REVIEW: 'in_review',
  IN_REVIEW: 'in_review',
  WAITING_FOR_EXPORT_COMPLIANCE: 'in_review',
  READY_FOR_REVIEW: 'in_review',
  REJECTED: 'in_review',
  METADATA_REJECTED: 'in_review',
  INVALID_BINARY: 'in_review',
  ACCEPTED: 'in_review',
  PENDING_DEVELOPER_RELEASE: 'approved',
  PENDING_APPLE_RELEASE: 'approved',
  PROCESSING_FOR_DISTRIBUTION: 'approved',
  PREPARE_FOR_SUBMISSION: 'editable',
  DEVELOPER_REJECTED: 'editable',
  REPLACED_WITH_NEW_VERSION: 'past',
};

/** Exact table; anything not listed (PENDING_CONTRACT, a new state) is `unknown`. */
export function versionRole(state: string): VersionRole {
  return Object.hasOwn(ROLE_BY_STATE, state) ? (ROLE_BY_STATE[state] as VersionRole) : 'unknown';
}

export type AppleBuildUse =
  | { kind: 'store_version'; versionId: string; versionString: string; state: string; role: VersionRole }
  | { kind: 'group'; groupId: string; name: string; internal: boolean; viaAllBuilds: boolean }
  | { kind: 'beta_review'; state: string };

export type ExpireRefusal =
  | 'already_expired'
  | 'not_processed'
  | 'live_version'
  | 'in_store_review'
  | 'unknown_version_state'
  | 'in_beta_review';

export interface ExpireDecision {
  refusal: ExpireRefusal | null;
  reason: string | null;
  confirmReasons: string[];
}

export interface AppleBuildRow {
  build: AppleInventoryBuild;
  label: string;
  state: BuildListState;
  uses: AppleBuildUse[];
  expire: ExpireDecision;
}

/** Second, independent source for the expire guard: the versions of a fresh getReleaseContext (include=build). */
export type ProtectedBuilds = ReadonlyMap<
  string,
  {
    refusal: ExpireRefusal;
    reason: string;
    /** the version behind the entry; lets `appleBuildRows` add the `store_version` use the inventory lacked */
    version?: { id: string; versionString: string; state: string; role: VersionRole };
  }
>;

const PRIORITY: readonly ExpireRefusal[] = ['live_version', 'in_store_review', 'unknown_version_state'];

/**
 * Per build id, why it must not be expired: the build of every `live` version, of every version in or awaiting
 * store review, of a version in an unknown state, and of the previous version while the live version's phased
 * release is ACTIVE or PAUSED. Builds of `editable` and other `past` versions are not listed.
 */
export function protectedBuilds(versions: readonly AppleVersion[]): ProtectedBuilds {
  const out = new Map<string, { refusal: ExpireRefusal; reason: string; version?: { id: string; versionString: string; state: string; role: VersionRole } }>();
  const add = (v: AppleVersion, refusal: ExpireRefusal, reason: string) => {
    if (!v.build) return;
    const prev = out.get(v.build.id);
    if (prev && PRIORITY.indexOf(prev.refusal) <= PRIORITY.indexOf(refusal)) return;
    const state = versionState(v);
    out.set(v.build.id, { refusal, reason, version: { id: v.id, versionString: v.versionString, state, role: versionRole(state) } });
  };
  for (const v of versions) {
    const state = versionState(v);
    switch (versionRole(state)) {
      case 'live':
        add(v, 'live_version', `Build of the live version ${v.versionString}`);
        break;
      case 'in_review':
      case 'approved':
        add(v, 'in_store_review', `Build of version ${v.versionString}, in App Store review`);
        break;
      case 'unknown':
        add(v, 'unknown_version_state', `Version ${v.versionString} is in state ${state}: check App Store Connect`);
        break;
      default:
        break;
    }
  }
  const sorted = sortVersions(versions);
  const live = sorted.find((v) => versionState(v) === RFD) ?? null;
  const phase = live?.phased?.state;
  if (live && (phase === 'ACTIVE' || phase === 'PAUSED')) {
    const liveAt = isoTime(live.createdDate);
    const previous = sorted.find(
      (v) => v.id !== live.id && isoTime(v.createdDate) <= liveAt && [RFD, REPLACED].includes(versionState(v)),
    );
    if (previous) {
      add(previous, 'live_version', `Build of version ${previous.versionString}, still served during the phased release`);
    }
  }
  return out;
}

function listState(b: AppleInventoryBuild): BuildListState {
  if (b.expired) return 'expired';
  switch (b.processingState) {
    case 'VALID':
      return 'valid';
    case 'FAILED':
      return 'failed';
    case 'INVALID':
      return 'invalid';
    default:
      return 'processing';
  }
}

const BETA_REVIEW_STATES: readonly string[] = ['WAITING_FOR_BETA_REVIEW', 'IN_BETA_REVIEW'];

function usesOf(b: AppleInventoryBuild, groups: readonly AppleBetaGroup[], state: BuildListState): AppleBuildUse[] {
  const uses: AppleBuildUse[] = [];
  if (b.storeVersion) {
    uses.push({
      kind: 'store_version',
      versionId: b.storeVersion.id,
      versionString: b.storeVersion.versionString,
      state: b.storeVersion.state,
      role: versionRole(b.storeVersion.state),
    });
  }
  const seen = new Set<string>();
  for (const g of groups) {
    const listed = b.groupIds.includes(g.id);
    const viaAll = !listed && g.isInternal && g.hasAccessToAllBuilds && state === 'valid';
    if (!listed && !viaAll) continue;
    if (seen.has(g.id)) continue;
    seen.add(g.id);
    uses.push({ kind: 'group', groupId: g.id, name: g.name, internal: g.isInternal, viaAllBuilds: viaAll });
  }
  const external = effectiveExternalState(b);
  if (external !== null && BETA_REVIEW_STATES.includes(external)) uses.push({ kind: 'beta_review', state: external });
  return uses;
}

export function allowedExpire(
  row: Pick<AppleBuildRow, 'build' | 'state' | 'uses'>,
  protectedIds?: ProtectedBuilds,
): ExpireDecision {
  const refuse = (refusal: ExpireRefusal, reason: string): ExpireDecision => ({ refusal, reason, confirmReasons: [] });
  if (row.state === 'expired') return refuse('already_expired', 'Already expired');
  if (row.state !== 'valid') return refuse('not_processed', 'Only processed builds can be expired');
  const guarded = protectedIds?.get(row.build.id);
  if (guarded) return refuse(guarded.refusal, guarded.reason);
  const versions = row.uses.filter((u): u is Extract<AppleBuildUse, { kind: 'store_version' }> => u.kind === 'store_version');
  const live = versions.find((u) => u.role === 'live');
  if (live) return refuse('live_version', `Build of the live version ${live.versionString}`);
  const review = versions.find((u) => u.role === 'in_review' || u.role === 'approved');
  if (review) return refuse('in_store_review', `Build of version ${review.versionString}, in App Store review`);
  const unknown = versions.find((u) => u.role === 'unknown');
  if (unknown) {
    return refuse('unknown_version_state', `Version ${unknown.versionString} is in state ${unknown.state}: check App Store Connect`);
  }
  if (row.uses.some((u) => u.kind === 'beta_review')) return refuse('in_beta_review', 'In Beta App Review');
  const confirmReasons: string[] = [];
  for (const u of row.uses) {
    if (u.kind === 'group') confirmReasons.push(`In group ${u.name}`);
    else if (u.kind === 'store_version' && u.role === 'editable') confirmReasons.push(`Attached to version ${u.versionString}`);
  }
  return { refusal: null, reason: null, confirmReasons };
}

/** Newest upload first. A build protected by either source (inventory relationship or `protectedIds`) is not expirable. */
export function appleBuildRows(inv: AppleBuildInventory, protectedIds?: ProtectedBuilds): AppleBuildRow[] {
  return [...inv.builds]
    .sort((a, b) => isoTime(b.uploadedDate) - isoTime(a.uploadedDate))
    .map((build): AppleBuildRow => {
      const state = listState(build);
      const uses = usesOf(build, inv.groups, state);
      const extra = protectedIds?.get(build.id)?.version;
      if (extra && !uses.some((u) => u.kind === 'store_version')) {
        uses.unshift({ kind: 'store_version', versionId: extra.id, versionString: extra.versionString, state: extra.state, role: extra.role });
      }
      const label = build.marketingVersion ? `${build.marketingVersion} (${build.number})` : `Build ${build.number}`;
      return { build, label, state, uses, expire: allowedExpire({ build, state, uses }, protectedIds) };
    });
}

export interface PlayBuildRow {
  versionCode: string;
  type: 'bundle' | 'apk';
  label: string;
  name: string | null;
  sha256: string | null;
  tracks: PlayCandidatePlacement[];
  where: string;
}

/** Newest versionCode first; labelled like the build picker. */
export function playBuildRows(inv: PlayBuildInventory, labels: Readonly<Record<string, string>>): PlayBuildRow[] {
  const pick = (type: 'bundle' | 'apk') =>
    inv.artifacts.filter((a) => a.type === type).map((a) => ({ versionCode: a.versionCode, sha256: a.sha256 ?? '' }));
  return playCandidates({ tracks: inv.tracks, bundles: pick('bundle'), apks: pick('apk') }, labels).map((c) => ({
    versionCode: c.versionCode,
    type: c.type,
    label: c.label,
    name: c.name,
    sha256: c.sha256 || null,
    tracks: c.tracks,
    where: c.where,
  }));
}

/** Builds one "Expire builds" run takes at most (the action, the service and the Builds page share it). */
export const EXPIRE_MAX_BUILDS = 50;
