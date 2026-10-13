import type {
  GoogleAppState,
  PlayCommitResult,
  PlayReleaseContext,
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
  /** on demand only, never in sync */
  getTrackTesters(pkg: string, track: string): Promise<{ googleGroups: string[] }>;
  promote(pkg: string, input: PromoteInput): Promise<PlayCommitResult>;
  updateRollout(pkg: string, input: RolloutInput): Promise<PlayCommitResult>;
}
