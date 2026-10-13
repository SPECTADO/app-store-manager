import type { IconRead } from '@/lib/stores/icon';
import type {
  GoogleAppState,
  PlayCommitResult,
  PlayReleaseContext,
  PlayStatsInput,
  PlayStatsResult,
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
}

/** The stats part of GoogleStore, built separately (LIVE google/live/stats.ts, MOCK mock/google-stats.ts) and spread in. */
export type GoogleStatsMethods = Pick<GoogleStore, 'fetchStats'>;
