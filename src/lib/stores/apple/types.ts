/** Normalized Apple types (store-adapter.md §1). Adapters return these; src/lib/domain classifies them. */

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

export interface AppleBetaGroup {
  id: string;
  name: string;
  isInternal: boolean;
  hasAccessToAllBuilds: boolean;
  publicLinkEnabled: boolean;
  publicLink: string | null;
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
