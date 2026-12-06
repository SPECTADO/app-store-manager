import type { IconRead } from '@/lib/stores/icon';
import type {
  GoogleAppState,
  PlayBuildInventory,
  PlayCommitResult,
  PlayDeveloperUser,
  PlayGrant,
  PlayReleaseContext,
  PlayStatsInput,
  PlayStatsResult,
  PlayUserCreateInput,
  PromoteInput,
  RolloutInput,
} from './types';

/**
 * One Play developer service account (store-adapter.md §2). LIVE and MOCK implement it; methods throw only
 * StoreError. Every commit uses changesInReviewBehavior=ERROR_IF_IN_REVIEW (ADR-0013).
 */
export interface GoogleStore {
  testConnection(): Promise<void>;
  /** not_found when the package is unknown or not shared with the service account */
  verifyPackage(pkg: string): Promise<void>;
  /** sync */
  readAppState(pkg: string): Promise<GoogleAppState>;
  /** wizard / promote form, always fresh */
  getReleaseContext(pkg: string): Promise<PlayReleaseContext>;
  /**
   * Icon (ADR-0020): E{ details (default language); listings/{language}/icon }. Downloads only when the image sha256
   * differs from `knownKey`.
   */
  readIcon(pkg: string, knownKey: string | null): Promise<IconRead>;
  /** on demand only, never in sync */
  getTrackTesters(pkg: string, track: string): Promise<{ googleGroups: string[] }>;
  promote(pkg: string, input: PromoteInput): Promise<PlayCommitResult>;
  updateRollout(pkg: string, input: RolloutInput): Promise<PlayCommitResult>;

  /**
   * Usage stats (docs/design/stats.md §3; LIVE google/live/stats.ts, MOCK mock/google-stats.ts). read: per month
   * objects.list prefix stats/installs/installs_<pkg>_<yyyyMM>; downloads only a changed generation. A second token
   * with the read-only Cloud Storage scope only (GCS_READ_SCOPE in google/live/gcs.ts).
   */
  fetchStats(input: PlayStatsInput): Promise<PlayStatsResult>;

  // ── Builds (design v2-rework §2.4) ─────────────────────────────────────────────────────────────────────────

  /** on demand: E{ bundles.list · apks.list · tracks.list }, no commit */
  listBuilds(pkg: string): Promise<PlayBuildInventory>;

  // ── Developer-account users (design v2-rework §2.4; ADR-0025, account path ADR-0027) ───────────────────────

  /** developer-account users; no edit, no edit lock, ADR-0013 does not apply */
  listDeveloperUsers(developerId: string): Promise<PlayDeveloperUser[]>;
  createDeveloperUser(developerId: string, input: PlayUserCreateInput): Promise<PlayDeveloperUser>;
  updateDeveloperUser(
    developerId: string,
    email: string,
    developerAccountPermissions: string[],
  ): Promise<PlayDeveloperUser>;
  deleteDeveloperUser(developerId: string, email: string): Promise<void>;
  createGrant(developerId: string, email: string, grant: PlayGrant): Promise<PlayGrant>;
  updateGrant(
    developerId: string,
    email: string,
    packageName: string,
    appLevelPermissions: string[],
  ): Promise<PlayGrant>;
  deleteGrant(developerId: string, email: string, packageName: string): Promise<void>;
}

/** The stats part of GoogleStore, built separately (LIVE google/live/stats.ts, MOCK mock/google-stats.ts) and spread in. */
export type GoogleStatsMethods = Pick<GoogleStore, 'fetchStats'>;

/** The builds part of GoogleStore (design v2-rework §2), built separately and spread in. */
export type GoogleBuildMethods = Pick<GoogleStore, 'listBuilds'>;

/** The developer-account users part of GoogleStore (design v2-rework §2), built separately and spread in. */
export type GoogleUserMethods = Pick<
  GoogleStore,
  | 'listDeveloperUsers'
  | 'createDeveloperUser'
  | 'updateDeveloperUser'
  | 'deleteDeveloperUser'
  | 'createGrant'
  | 'updateGrant'
  | 'deleteGrant'
>;
