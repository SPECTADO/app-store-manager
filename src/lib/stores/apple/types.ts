/** Normalized Apple types (store-adapter.md §1). Adapters return these; src/lib/domain classifies them. */
import type { AppleReportKind, StatsDailyRow } from '@/lib/domain/stats/types';
import type { StoreErrorJson } from '@/lib/stores/errors';

export type ISO = string;

export type PhasedReleaseState = 'INACTIVE' | 'ACTIVE' | 'PAUSED' | 'COMPLETE';
export type AppleReleaseType = 'MANUAL' | 'AFTER_APPROVAL' | 'SCHEDULED';
export type AppleBuildAudience = 'INTERNAL_ONLY' | 'APP_STORE_ELIGIBLE';

export interface AppleAppSummary {
  id: string;
  name: string;
  bundleId: string;
  sku: string;
}

export interface ApplePhasedRelease {
  id: string;
  state: PhasedReleaseState;
  startDate: ISO | null;
  /** currentDayNumber */
  day: number | null;
  /** raw value; unit UNCONFIRMED */
  totalPauseDuration: number | null;
}

export interface AppleVersion {
  id: string;
  versionString: string;
  /** appVersionState ?? mapped appStoreState */
  state: string;
  /** raw appStoreState, for display */
  legacyState: string | null;
  releaseType: AppleReleaseType | null;
  earliestReleaseDate: ISO | null;
  createdDate: ISO;
  build: { id: string; number: string } | null;
  phased: ApplePhasedRelease | null;
}

export interface AppleBuild {
  id: string;
  number: string;
  marketingVersion: string | null;
  uploadedDate: ISO;
  expirationDate: ISO | null;
  expired: boolean;
  processingState: string;
  audience: AppleBuildAudience | null;
  usesNonExemptEncryption: boolean | null;
  internalState: string | null;
  externalState: string | null;
  betaReview: { state: string; submittedDate: ISO | null } | null;
  groupIds: string[];
}

/** Known `AppleBuild.processingState` values; the field stays `string` (unknown values pass through). */
export type AppleProcessingState = 'PROCESSING' | 'FAILED' | 'INVALID' | 'VALID';

export interface AppleBetaGroup {
  id: string;
  name: string;
  isInternal: boolean;
  hasAccessToAllBuilds: boolean;
  publicLinkEnabled: boolean;
  publicLink: string | null;
  /** v2 (design v2-rework §2.2); stored schema-1 groups get the defaults from reclassify (§3.6) */
  publicLinkId: string | null;
  publicLinkLimitEnabled: boolean;
  publicLinkLimit: number | null;
}

/** A build of the on-demand inventory (ADR-0015) with the App Store version it is attached to. */
export interface AppleInventoryBuild extends AppleBuild {
  /** include=appStoreVersion; state = appVersionState ?? mapped appStoreState */
  storeVersion: { id: string; versionString: string; state: string } | null;
}

export interface AppleBuildInventory {
  builds: AppleInventoryBuild[];
  groups: AppleBetaGroup[];
  /** more builds than the page cap allowed */
  truncated: boolean;
}

/** Only the keys present are sent. limit 1..10000. */
export interface ApplePublicLinkPatch {
  enabled?: boolean;
  limitEnabled?: boolean;
  limit?: number | null;
}

// ── Store-account users (design v2-rework §2.2) ────────────────────────────────────────────────────────────

export type AppleUserRole =
  | 'ADMIN'
  | 'FINANCE'
  | 'ACCOUNT_HOLDER'
  | 'SALES'
  | 'MARKETING'
  | 'APP_MANAGER'
  | 'DEVELOPER'
  | 'ACCESS_TO_REPORTS'
  | 'CUSTOMER_SUPPORT'
  | 'CREATE_APPS'
  | 'CLOUD_MANAGED_DEVELOPER_ID'
  | 'CLOUD_MANAGED_APP_DISTRIBUTION'
  | 'GENERATE_INDIVIDUAL_KEYS';

export interface AppleVisibleApp {
  id: string;
  name: string | null;
}

export interface AppleTeamUser {
  id: string;
  /** the Apple Account email */
  username: string;
  firstName: string | null;
  lastName: string | null;
  /** AppleUserRole values; unknown values pass through */
  roles: string[];
  allAppsVisible: boolean;
  provisioningAllowed: boolean;
  visibleApps: AppleVisibleApp[];
  /** more than limit[visibleApps]=50: read the full list with listUserVisibleApps */
  visibleAppsTruncated: boolean;
}

export interface AppleTeamInvitation extends Omit<AppleTeamUser, 'username'> {
  email: string;
  /** optional in the API answer (§9): missing → null */
  expirationDate: ISO | null;
}

export interface AppleTeamInviteInput {
  email: string;
  firstName: string;
  lastName: string;
  roles: AppleUserRole[];
  allAppsVisible: boolean;
  provisioningAllowed: boolean;
  visibleAppIds: string[];
}

export interface AppleTeamUserPatch {
  roles: AppleUserRole[];
  allAppsVisible: boolean;
  provisioningAllowed: boolean;
  /**
   * undefined = app access is not touched (no `relationships.visibleApps` in the PATCH); an array = the COMPLETE new
   * list (full replacement); ignored when allAppsVisible
   */
  visibleAppIds?: string[];
}

export interface AppleRateLimit {
  limit: number;
  remaining: number;
}

export interface AppleAppState {
  appId: string;
  versions: AppleVersion[];
  builds: AppleBuild[];
  groups: AppleBetaGroup[];
  rateLimit: AppleRateLimit | null;
}

export interface AppleTester {
  id: string;
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  inviteType: string | null;
  state: string | null;
}

export interface AppleSubmissionItem {
  id: string;
  /** READY_FOR_REVIEW | ACCEPTED | APPROVED | REJECTED | REMOVED | unknown */
  state: string;
  versionId: string | null;
}

export interface AppleSubmission {
  id: string;
  /** READY_FOR_REVIEW | WAITING_FOR_REVIEW | IN_REVIEW | UNRESOLVED_ISSUES | CANCELING | COMPLETING */
  state: string;
  /** appStoreVersionForReview */
  versionId: string | null;
  items: AppleSubmissionItem[];
}

export interface AppleLocalization {
  id: string;
  locale: string;
  whatsNew: string | null;
}

export interface AppleReleaseContext {
  versions: AppleVersion[];
  submissions: AppleSubmission[];
  /** of the editable version, [] if none */
  localizations: AppleLocalization[];
  builds: AppleBuild[];
  /** some version was ever live → whatsNew allowed */
  hasLiveHistory: boolean;
}

export interface BetaReviewPrecheck {
  blockers: string[];
  /** store data only; [] in v1 */
  warnings: string[];
}

export interface AppleTesterInput {
  email: string;
  firstName?: string;
  lastName?: string;
}

export interface AppleCreateVersionInput {
  versionString: string;
  releaseType: 'MANUAL' | 'AFTER_APPROVAL';
  buildId?: string;
}

export interface AppleUpdateVersionInput {
  versionString?: string;
  releaseType?: 'MANUAL' | 'AFTER_APPROVAL';
}

/** Plaintext Apple credentials. Exists only inside the registry / adapter closure (ADR-0003). */
export interface AppleCredentials {
  issuerId: string;
  keyId: string;
  /** PKCS#8 PEM of the .p8 key */
  p8: string;
}

/** Encrypted secret payload (security.md §1). */
export interface AppleSecretPayload {
  p8: string;
}

// ── Usage stats (docs/design/stats.md §3) ──────────────────────────────────────────────────────────────────

/** An ONGOING analytics report request of one app. */
export interface AppleStatsRequest {
  id: string;
  stoppedDueToInactivity: boolean;
}

export interface AppleStatsInput {
  appId: string;
  requestId: string;
  /** cached report ids; a missing id is resolved by name (pickReport) */
  reportIds: Partial<Record<AppleReportKind, string>>;
  /** ingested instance ids (id → processingDate) are skipped; any other id is fetched, whatever its date */
  seen: Partial<Record<AppleReportKind, Record<string, string>>>;
  /** per report, newest first; default 40 (35-day retention) */
  maxInstances?: number;
}

/** One report's outcome: its rows, or an error for this report only (report_not_found / ambiguous / format). */
export type AppleReportOutcome =
  | {
      reportId: string;
      rows: StatsDailyRow[];
      /** only fully processed instances; a failed one is retried on the next run */
      processed: { id: string; processingDate: string }[];
    }
  | { error: StoreErrorJson; candidates?: string[] };

export interface AppleStatsResult {
  reports: Record<AppleReportKind, AppleReportOutcome>;
  rateLimit: AppleRateLimit | null;
}
