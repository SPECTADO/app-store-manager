import type { ProgressFn } from '@/lib/stores/errors';
import type { IconRead } from '@/lib/stores/icon';
import type {
  AppleAppState,
  AppleAppSummary,
  AppleBetaGroup,
  AppleBuildInventory,
  AppleCreateVersionInput,
  ApplePublicLinkPatch,
  AppleReleaseContext,
  AppleStatsInput,
  AppleStatsRequest,
  AppleStatsResult,
  AppleTeamInvitation,
  AppleTeamInviteInput,
  AppleTeamUser,
  AppleTeamUserPatch,
  AppleTester,
  AppleTesterInput,
  AppleUpdateVersionInput,
  AppleVersion,
  AppleVisibleApp,
  BetaReviewPrecheck,
} from './types';

/**
 * One App Store Connect team key (store-adapter.md §1). LIVE and MOCK implement it; methods throw only StoreError.
 * Multi-step methods take an optional `onProgress` and attach the same object to a thrown `StoreError.progress`.
 */
export interface AppleStore {
  testConnection(): Promise<void>;
  listApps(): Promise<AppleAppSummary[]>;
  /** sync */
  readAppState(appId: string): Promise<AppleAppState>;
  /** wizard, always fresh */
  getReleaseContext(appId: string): Promise<AppleReleaseContext>;
  /**
   * Icon (ADR-0020): iconAssetToken of the newest processed iOS build (expired builds count). Downloads only when the
   * template URL differs from `knownKey`. A 429 is never retried (the icon job skips the account).
   */
  readIcon(appId: string, knownKey: string | null): Promise<IconRead>;
  listGroupTesters(groupId: string): Promise<AppleTester[]>;
  /** internal-group precheck; null when no ASC user has that username */
  findAscUser(email: string): Promise<{ id: string; username: string } | null>;
  betaReviewPrecheck(appId: string, buildId: string): Promise<BetaReviewPrecheck>;
  addBuildToGroup(groupId: string, buildId: string): Promise<void>;
  removeBuildFromGroup(groupId: string, buildId: string): Promise<void>;
  submitBetaReview(buildId: string): Promise<{ state: string }>;
  declareEncryption(buildId: string, usesNonExemptEncryption: boolean): Promise<void>;
  addTester(appId: string, groupId: string, tester: AppleTesterInput): Promise<AppleTester>;
  /** removes the tester from the group only, never from the team */
  removeTester(groupId: string, testerId: string): Promise<void>;
  createVersion(appId: string, input: AppleCreateVersionInput): Promise<AppleVersion>;
  updateVersion(versionId: string, patch: AppleUpdateVersionInput): Promise<void>;
  setVersionBuild(versionId: string, buildId: string): Promise<void>;
  setWhatsNew(versionId: string, text: string, onProgress?: ProgressFn): Promise<{ locales: string[] }>;
  enablePhasedRelease(versionId: string): Promise<{ phasedId: string }>;
  disablePhasedRelease(phasedId: string): Promise<void>;
  submitForReview(
    appId: string,
    versionId: string,
    onProgress?: ProgressFn,
  ): Promise<{ submissionId: string; reused: boolean }>;
  cancelReview(submissionId: string): Promise<void>;
  resolveAndResubmit(submissionId: string, onProgress?: ProgressFn): Promise<{ resolvedItemIds: string[] }>;
  removeSubmissionItem(itemId: string): Promise<void>;
  /** irreversible; never retried */
  releaseVersion(versionId: string): Promise<void>;
  setPhasedState(phasedId: string, state: 'PAUSED' | 'ACTIVE' | 'COMPLETE'): Promise<void>;

  // ── Builds (design v2-rework §2.1; ADR-0024) ───────────────────────────────────────────────────────────────

  /**
   * on demand (ADR-0015): every build of the app, newest first, plus all beta groups.
   * opts.groupId: only builds assigned to that group; opts.maxPages: 1..5, default 5 (200 builds per page)
   */
  listBuilds(appId: string, opts?: { groupId?: string; maxPages?: number }): Promise<AppleBuildInventory>;
  /** on demand: the beta groups of the app only (sync call C, one request) */
  listBetaGroups(appId: string): Promise<AppleBetaGroup[]>;
  /** irreversible; PATCH expired=true; one build per call (Apple has no batch) */
  expireBuild(buildId: string): Promise<void>;
  /** external groups only; returns the group as Apple now reports it */
  updateGroupPublicLink(groupId: string, patch: ApplePublicLinkPatch): Promise<AppleBetaGroup>;

  // ── Store-account users (design v2-rework §2.1; ADR-0025, account path ADR-0027) ───────────────────────────

  /** on demand; needs a team key with the Admin role (403 → StoreError permission) */
  listTeamUsers(): Promise<AppleTeamUser[]>;
  listTeamInvitations(): Promise<AppleTeamInvitation[]>;
  /** the complete visible-apps list of one user, all pages (for users with `visibleAppsTruncated`) */
  listUserVisibleApps(userId: string): Promise<AppleVisibleApp[]>;
  inviteTeamUser(input: AppleTeamInviteInput): Promise<AppleTeamInvitation>;
  updateTeamUser(userId: string, patch: AppleTeamUserPatch): Promise<AppleTeamUser>;
  /** irreversible; never retried */
  removeTeamUser(userId: string): Promise<void>;
  cancelTeamInvitation(invitationId: string): Promise<void>;

  // ── Usage stats (docs/design/stats.md §3; LIVE apple/live/stats.ts, MOCK mock/apple-stats.ts) ──────────────

  /** read: GET /v1/apps/{id}/analyticsReportRequests?filter[accessType]=ONGOING; non-stopped preferred; null if none */
  findStatsRequest(appId: string): Promise<AppleStatsRequest | null>;
  /**
   * MUTATION (the caller audits 'apple.stats.setup'; only sync/stats-app.ts calls it, ADR-0019): DELETE `existing`
   * if stopped, then POST ONGOING. 409 → re-list and return the found request, else state_conflict. 403 →
   * StoreError permission (body kept: FORBIDDEN_ERROR).
   */
  ensureStatsSetup(appId: string, existing: AppleStatsRequest | null): Promise<AppleStatsRequest>;
  /** read: reports → DAILY instances → segments → gunzip → parse. A 429 is never retried (the job defers the account). */
  fetchStats(input: AppleStatsInput): Promise<AppleStatsResult>;
}

/** The stats part of AppleStore, built separately (LIVE apple/live/stats.ts, MOCK mock/apple-stats.ts) and spread in. */
export type AppleStatsMethods = Pick<AppleStore, 'findStatsRequest' | 'ensureStatsSetup' | 'fetchStats'>;

/** The builds part of AppleStore (design v2-rework §2), built separately and spread in. */
export type AppleBuildMethods = Pick<
  AppleStore,
  'listBuilds' | 'listBetaGroups' | 'expireBuild' | 'updateGroupPublicLink'
>;

/** The store-account users part of AppleStore (design v2-rework §2), built separately and spread in. */
export type AppleUserMethods = Pick<
  AppleStore,
  | 'listTeamUsers'
  | 'listTeamInvitations'
  | 'listUserVisibleApps'
  | 'inviteTeamUser'
  | 'updateTeamUser'
  | 'removeTeamUser'
  | 'cancelTeamInvitation'
>;
