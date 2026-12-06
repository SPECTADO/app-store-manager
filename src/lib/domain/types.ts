/**
 * Pure domain contracts (domain-model.md, sync.md §4, db-schema.md §2). Type-only imports; no I/O.
 * Store-normalized inputs (AppleAppState, GoogleAppState, ...) live in src/lib/stores/{apple,google}/types.ts.
 */
import type {
  AppleBetaGroup,
  AppleBuild,
  AppleRateLimit,
  AppleVersion,
  PhasedReleaseState,
} from '@/lib/stores/apple/types';
import type { StoreErrorJson } from '@/lib/stores/errors';
import type { PlaySummaries, PlayTrack } from '@/lib/stores/google/types';

export type { StoreErrorJson, StoreErrorKind } from '@/lib/stores/errors';

// ── Enums (domain-model.md §1) ─────────────────────────────────────────────────────────────────────────────

export type Role = 'admin' | 'member';
export type UserStatus = 'invited' | 'active' | 'disabled';
export type Store = 'apple' | 'google';
/** Google only; set to 'on' automatically when APPROVED_NOT_PUBLISHED is seen. */
export type ManagedPublishing = 'unknown' | 'on' | 'off';
/** error keeps the previous data */
export type SnapshotStatus = 'ok' | 'error';
export type AuditOutcome = 'pending' | 'ok' | 'error';
export type Bucket = 'live' | 'public_testing' | 'private_testing' | 'pending_review' | 'needs_action' | 'rejected';
/** rolling_out = phased (Apple) or staged (Play) */
export type LiveRole = 'current' | 'rolling_out';
export type PhasedState = PhasedReleaseState;

export const BUCKETS: readonly Bucket[] = [
  'live',
  'public_testing',
  'private_testing',
  'pending_review',
  'needs_action',
  'rejected',
];

/** The signed-in user as seen by guards and services. Role is read from the users row on every request. */
export interface Actor {
  id: string;
  email: string;
  role: Role;
}

/**
 * The scheduler as the author of an audited store mutation (stats.md §6, ADR-0019): written as `userId null`,
 * `userEmail 'system (scheduler)'`; the audit page shows "System". Only `audit/audit.ts` defines the instance.
 */
export interface SystemActor {
  kind: 'system';
  id: null;
  email: 'system (scheduler)';
}

// ── Snapshot entries (domain-model.md §2) ──────────────────────────────────────────────────────────────────

export type SnapshotRollout =
  | { kind: 'phased'; state: PhasedState; day: number | null; pauseDays: number | null }
  | { kind: 'staged'; status: 'inProgress' | 'halted'; fraction: number | null };

export interface SnapshotEntryRefs {
  versionId?: string;
  buildId?: string;
  /** Apple build entries: the TestFlight group whose page manages the build (absent in older snapshots) */
  groupId?: string;
  submissionId?: string;
  phasedId?: string;
  track?: string;
  versionCodes?: string[];
}

export interface SnapshotEntry {
  /** 'draft' = in preparation; product page only, never counted on the dashboard */
  bucket: Bucket | 'draft';
  /** stable: 'asv:<versionId>' | 'build:<buildId>' | 'play:<track>:<maxVersionCode>' */
  key: string;
  /** "3.2.0 (812)" / "Release 3.3 (330)" */
  label: string;
  /** Apple versionString or preReleaseVersion.version; Play release name */
  version: string | null;
  /** Apple build number; Play max(versionCodes) */
  build: string | null;
  /** store state that drove the mapping, e.g. 'IN_REVIEW', 'inProgress/PUBLISHED' */
  rawState: string;
  /** group names (comma separated) or track name */
  channel?: string;
  liveRole?: LiveRole;
  rollout?: SnapshotRollout;
  /** user-facing next step */
  hint?: string;
  /** ISO; createdDate / uploadedDate / submittedDate when known */
  since?: string | null;
  refs: SnapshotEntryRefs;
}

// ── Release stages (domain-model.md §5) ────────────────────────────────────────────────────────────────────

export type ApplePendingStage =
  | 'settling'
  | 'none'
  | 'draft'
  | 'ready_for_review'
  | 'in_review'
  | 'unresolved'
  | 'awaiting_release'
  | 'releasing';

export interface AppleStage {
  pending: ApplePendingStage | null;
  rollout: PhasedState | null;
}

/**
 * Google production stage. 'idle' = no pending release (live or nothing). 'halted' = halted staged rollout with a
 * userFraction; 'halted_no_fraction' = halted without one (Play resumes it only to completed).
 */
export type PlayReleaseStage =
  | 'idle'
  | 'draft'
  | 'in_review'
  | 'not_sent'
  | 'approved_unpublished'
  | 'rejected'
  | 'rolling_out'
  | 'halted'
  | 'halted_no_fraction';

export type AppleReleaseAction =
  | 'saveDraft'
  | 'submitForReview'
  | 'cancelReview'
  | 'resolveAndResubmit'
  | 'removeSubmissionItem'
  | 'releaseVersion'
  | 'enablePhased'
  | 'disablePhased'
  | 'pausePhased'
  | 'resumePhased'
  | 'completePhased'
  /** one-step send (design v2-rework §3.5): create/reuse the version, attach the build, submit */
  | 'sendToReview';

export type PlayReleaseAction = 'startRelease' | 'setFraction' | 'halt' | 'resume' | 'complete';

export type TestFlightBuildAction =
  | 'addBuildToGroup'
  | 'removeBuildFromGroup'
  | 'submitBetaReview'
  | 'declareEncryption';

// ── Snapshot JSON (sync.md §4) ─────────────────────────────────────────────────────────────────────────────

export const SNAPSHOT_SCHEMA = 2 as const;
export type SnapshotSchema = typeof SNAPSHOT_SCHEMA;

export interface AppleSnapshotState {
  versions: AppleVersion[];
  builds: AppleBuild[];
  groups: AppleBetaGroup[];
  rateLimit: AppleRateLimit | null;
}

export interface GoogleSnapshotState {
  tracks: PlayTrack[];
  summaries: PlaySummaries;
  reviewStateKnown: boolean;
  /** versionCode → last seen release name, ≤ 200 entries, carried forward between snapshots */
  versionLabels: Record<string, string>;
}

export interface StoreSnapshot {
  schema: SnapshotSchema;
  store: Store;
  storeAppId: string;
  /** ASC app id | package name */
  appRef: string;
  fetchedAt: string;
  durationMs: number;
  entries: SnapshotEntry[];
  stage: { apple?: AppleStage; google?: PlayReleaseStage };
  apple?: AppleSnapshotState;
  google?: GoogleSnapshotState;
  /**
   * One row per channel (design v2-rework §3.1/§3.3). Optional: a row whose reclassify failed stays on an older
   * schema without it (ADR-0012); every reader uses `snapshot.channels ?? []`.
   */
  channels?: ChannelRow[];
}

// ── Channel model (design v2-rework §3.1) ──────────────────────────────────────────────────────────────────

export type ChannelState =
  | 'available'
  | 'in_review'
  | 'waiting_for_review'
  | 'rejected'
  | 'rolling_out'
  | 'halted'
  | 'approved'
  | 'processing'
  | 'needs_action'
  | 'empty';

export type ChannelKind =
  | 'production'
  | 'testflight_internal'
  | 'testflight_external'
  | 'play_internal'
  | 'play_closed'
  | 'play_open';

export interface ChannelSlot {
  /** Apple: version string; Play: release name */
  version: string | null;
  /** Apple: build number; Play: max versionCode */
  build: string | null;
  state: Exclude<ChannelState, 'empty'>;
  rawState: string;
  rollout?: SnapshotRollout;
  hint?: string;
  since?: string | null;
  /** a plain draft: shown gray as "Draft", not counted as attention (§3.3) */
  quiet?: true;
  refs: SnapshotEntryRefs;
}

export interface ChannelRow {
  /** 'apple:production' | 'apple:group:<groupId>' | 'google:track:<track>' */
  key: string;
  store: Store;
  kind: ChannelKind;
  /** 'Production' | group name | 'Internal testing' | 'Closed testing · <track>' | 'Open testing' */
  name: string;
  /** next.state when next is rolling_out or halted; else current.state; 'empty' when current is null */
  state: ChannelState;
  /** what (most) users/testers of the channel get now */
  current: ChannelSlot | null;
  /** a newer item on its way (rolling out, halted, in review, rejected, approved, …) */
  next: ChannelSlot | null;
  groupId?: string;
  track?: string;
  /** testflight_external with the link enabled */
  publicLink?: string | null;
  /** TestFlight group with hasAccessToAllBuilds */
  allBuilds?: boolean;
}

// ── JSON column types (db-schema.md §2) ────────────────────────────────────────────────────────────────────

export interface AccountHealth {
  lastOkAt?: number;
  lastError?: StoreErrorJson & { at: number };
  /** Apple */
  rateLimit?: { limit: number; remaining: number; at: number };
  /** Apple */
  deferredUntil?: number;
  /**
   * Store-user management access (design v2-rework §4.2, ADR-0027): written only through patchAccountHealth by the
   * account path and the store-user reads; never affects sync health. Absent = not checked.
   */
  usersAccess?: { status: 'ok' | 'forbidden'; at: number };
}

export interface SnapshotError extends StoreErrorJson {
  at: number;
}

export type AuditAction =
  | 'user.invite'
  | 'user.reinvite'
  | 'user.role_change'
  | 'user.disable'
  | 'user.enable'
  | 'user.sessions_revoke'
  | 'account.create'
  | 'account.secret_replace'
  | 'account.rename'
  | 'account.delete'
  | 'account.bucket_set'
  | 'product.create'
  | 'product.rename'
  | 'product.delete'
  | 'product.link_app'
  | 'product.unlink_app'
  | 'app.managed_publishing_set'
  | 'apple.tf.build_add'
  | 'apple.tf.build_remove'
  | 'apple.tf.beta_review_submit'
  | 'apple.tf.encryption_declare'
  | 'apple.tf.tester_add'
  | 'apple.tf.tester_remove'
  | 'apple.release.draft_save'
  | 'apple.release.submit'
  | 'apple.release.cancel_review'
  | 'apple.release.resubmit'
  | 'apple.release.item_remove'
  | 'apple.release.release'
  | 'apple.release.phased_set'
  | 'apple.release.send'
  | 'apple.tf.public_link_set'
  | 'apple.build.expire'
  | 'apple.user.invite'
  | 'apple.user.update'
  | 'apple.user.remove'
  | 'apple.user.invitation_cancel'
  | 'apple.stats.setup'
  | 'google.track.promote'
  | 'google.release.submit'
  | 'google.release.rollout'
  | 'google.user.invite'
  | 'google.user.update'
  | 'google.user.remove'
  | 'google.grant.set'
  | 'google.link.set'
  | 'account.developer_id_set'
  | 'mock.advance_review'
  | 'backup.download'
  | 'backup.upload'
  | 'backup.restore'
  | 'backup.target_save'
  | 'backup.target_test';

/** audit_log.error_kind: a StoreErrorKind or one of these. */
export type AuditErrorKind = StoreErrorJson['kind'] | 'guard' | 'internal' | 'interrupted';

/** refreshApp trigger (sync.md §3). */
export type SyncTrigger = 'schedule' | 'manual' | 'action' | 'link';
