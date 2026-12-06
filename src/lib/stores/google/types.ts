import type { StatsCursor, StatsDailyRow } from '@/lib/domain/stats/types';
import type { StoreErrorJson } from '@/lib/stores/errors';

/** Normalized Google Play types (store-adapter.md §2). */

export type PlayTrackKind = 'production' | 'open' | 'internal' | 'closed' | 'form_factor';
export type PlayStatus = 'draft' | 'inProgress' | 'halted' | 'completed' | 'statusUnspecified';

export interface PlayReleaseNote {
  language: string;
  text: string;
}

export interface PlayTrackRelease {
  name: string | null;
  versionCodes: string[];
  status: PlayStatus;
  userFraction: number | null;
  releaseNotes: PlayReleaseNote[];
  countryTargeting?: unknown;
  inAppUpdatePriority?: number;
}

export interface PlayTrack {
  track: string;
  kind: PlayTrackKind;
  releases: PlayTrackRelease[];
}

export type PlayLifecycle =
  | 'DRAFT'
  | 'NOT_SENT_FOR_REVIEW'
  | 'IN_REVIEW'
  | 'APPROVED_NOT_PUBLISHED'
  | 'NOT_APPROVED'
  | 'PUBLISHED'
  | 'UNSPECIFIED';

export interface PlayReleaseSummary {
  releaseName: string | null;
  track: string;
  versionCodes: string[];
  lifecycle: PlayLifecycle;
}

/** Per track: the `releases.list` summaries, or the error of that call (snapshot stays ok, reviewStateKnown=false). */
export type PlaySummaries = Record<string, PlayReleaseSummary[] | { error: StoreErrorJson }>;

export interface GoogleAppState {
  packageName: string;
  tracks: PlayTrack[];
  summaries: PlaySummaries;
}

export interface PlayBundle {
  versionCode: string;
  sha256: string;
}

export interface PlayReleaseContext {
  tracks: PlayTrack[];
  bundles: PlayBundle[];
  /** the APKs of the same edit (apks.list), design v2-rework §2.4 */
  apks: PlayBundle[];
  languages: string[];
  defaultLanguage: string | null;
  productionSummaries: PlayReleaseSummary[];
}

// ── Builds and store-account users (design v2-rework §2.4) ─────────────────────────────────────────────────

export interface PlayArtifact {
  versionCode: string;
  type: 'bundle' | 'apk';
  sha256: string | null;
}

export interface PlayBuildInventory {
  artifacts: PlayArtifact[];
  tracks: PlayTrack[];
}

/** the API string verbatim; known values: INVITED, INVITATION_EXPIRED, ACCESS_GRANTED, ACCESS_EXPIRED; others pass through */
export type PlayAccessState = string;

export interface PlayGrant {
  packageName: string;
  appLevelPermissions: string[];
}

export interface PlayDeveloperUser {
  email: string;
  accessState: PlayAccessState;
  /** enum names verbatim; unknown values pass through */
  developerAccountPermissions: string[];
  /** from User.grants (output only); packageName '' = draft app */
  grants: PlayGrant[];
  /** true = cannot be fully managed by the API (always for the owner) */
  partial: boolean;
  expirationTime: string | null;
}

export interface PlayUserCreateInput {
  email: string;
  developerAccountPermissions: string[];
}

export interface PromoteInput {
  track: string;
  versionCode: string;
  status: 'completed' | 'inProgress' | 'draft';
  userFraction?: number;
  releaseName?: string;
  notes?: string;
  /** releaseKey()s the user confirmed; the plan must match or the call is refused (state_conflict) */
  expectSuperseded: string[];
}

export type RolloutOp = 'set_fraction' | 'halt' | 'resume' | 'complete';

export interface RolloutInput {
  track: 'production';
  versionCodes: string[];
  op: RolloutOp;
  userFraction?: number;
}

export interface PlayCommitResult {
  editId: string;
  sent: PlayTrackRelease[];
  superseded: PlayTrackRelease[];
  retired: PlayTrackRelease[];
}

/** Plaintext Google credentials. Exists only inside the registry / adapter closure (ADR-0003). */
export interface GoogleCredentials {
  clientEmail: string;
  /** the service-account JSON verbatim (also the encrypted payload) */
  serviceAccountJson: string;
}

// ── Usage stats (docs/design/stats.md §3) ──────────────────────────────────────────────────────────────────

export type PlayStatsFile = 'overview' | 'country';

export interface PlayStatsInput {
  pkg: string;
  /** 'pubsite_prod_rev_<digits>' (normalised, no gs://) */
  bucket: string;
  /** yyyyMM, newest first (playMonths) */
  months: string[];
  /** what the cursor last ingested per month; an unchanged generation is not downloaded */
  known: NonNullable<StatsCursor['google']>['months'];
}

export interface PlayStatsMonth {
  /** yyyyMM */
  month: string;
  /** object name of the chosen file, null when the month has none */
  object: string | null;
  file: PlayStatsFile | null;
  generation: string | null;
  /** generation differs from `known` (or the month is new): rows were downloaded and parsed */
  changed: boolean;
  /** only when changed */
  rows: StatsDailyRow[];
}

export interface PlayStatsResult {
  months: PlayStatsMonth[];
}
