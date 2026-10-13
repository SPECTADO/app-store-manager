import type { ProgressFn } from '@/lib/stores/errors';
import type { IconRead } from '@/lib/stores/icon';
import type {
  AppleAppState,
  AppleAppSummary,
  AppleCreateVersionInput,
  AppleReleaseContext,
  AppleStatsInput,
  AppleStatsRequest,
  AppleStatsResult,
  AppleTester,
  AppleTesterInput,
  AppleUpdateVersionInput,
  AppleVersion,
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
