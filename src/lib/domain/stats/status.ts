/**
 * Store error → usage-stats state (docs/design/stats.md §3 table). Pure and type-only: callers pass the error as
 * StoreErrorJson (anything that is not a StoreError becomes kind 'unknown' before it gets here).
 */
import type { Store } from '@/lib/domain/types';
import type { StoreErrorJson } from '@/lib/stores/errors';
import { appleReportReason } from './apple-reports';
import { REASON_STATUS } from './labels';
import type { StatsReason, StatsStatus } from './types';

/** Where the error happened: Apple find / setup (ensureStatsSetup) / fetch; Google list (fetchStats). */
export type StatsPhase = 'find' | 'setup' | 'fetch' | 'list';

/**
 * `StoreErrorJson.code` of a Cloud Storage download 404 (the object vanished between objects.list and objects.get).
 * Same value as GCS_OBJECT_NOT_FOUND in stores/google/live/gcs.ts (kept as a literal: domain never imports a live
 * adapter; status.test.ts checks the two stay equal). It is a transient store error, never a missing bucket.
 */
export const STATS_OBJECT_NOT_FOUND = 'GCS_OBJECT_NOT_FOUND';

export type StatsErrorClass =
  /** write this state on the app; `stopAccount`: the account's other apps get the same error without calls */
  | { effect: 'write'; status: StatsStatus; reason: StatsReason; stopAccount: boolean }
  /** rate limited: the row stays unchanged (not attempted); Apple defers the account */
  | { effect: 'defer' };

function write(reason: StatsReason, stopAccount = false): StatsErrorClass {
  return { effect: 'write', status: REASON_STATUS[reason], reason, stopAccount };
}

export function classifyStatsError(store: Store, phase: StatsPhase, e: Pick<StoreErrorJson, 'kind' | 'code'>): StatsErrorClass {
  switch (e.kind) {
    case 'auth':
      return write('store_error', true);
    case 'rate_limited':
      return { effect: 'defer' };
    case 'permission':
      if (store === 'apple') return write(phase === 'setup' ? 'admin_required' : 'reporting_role_required');
      if (phase === 'list') return write('bucket_forbidden');
      return write('store_error');
    case 'not_found':
      // Google: the bucket does not exist (a missing month file is not an error, the adapter returns file:null).
      // An object gone after the listing (code STATS_OBJECT_NOT_FOUND) is a store error: the bucket is fine.
      if (store === 'google' && phase === 'list' && e.code !== STATS_OBJECT_NOT_FOUND) return write('bucket_not_found');
      return write('store_error');
    default:
      return write('store_error');
  }
}

/**
 * The reason of one Apple report that failed on its own (AppleReportOutcome `{error}`): only that metric is
 * affected. The adapter's codes (APPLE_REPORT_ERROR: REPORT_NOT_FOUND / REPORT_AMBIGUOUS → report_not_found,
 * REPORT_FORMAT → format) decide first, via appleReportReason; without one of them, kind not_found / validation
 * stand for the same.
 */
export function reportErrorReason(e: Pick<StoreErrorJson, 'kind' | 'code'>): StatsReason {
  const byCode = appleReportReason(e);
  if (byCode) return byCode;
  if (e.kind === 'permission') return 'reporting_role_required';
  if (e.kind === 'not_found') return 'report_not_found';
  if (e.kind === 'validation') return 'format';
  return 'store_error';
}
