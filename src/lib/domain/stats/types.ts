/**
 * Usage-stats contracts (docs/design/stats.md §2). Type-only: the enums of `app_stats` / `app_stats_daily` live in
 * src/db/schema.ts and are derived here, so the DB and the domain cannot drift.
 */
import type { AppStatsDailyRow } from '@/db/schema';

/** Status of one app's stats (the most severe metric state: needs_setup > error > pending > ok). */
export type StatsStatus = 'ok' | 'pending' | 'needs_setup' | 'error';

/** Why a metric (or the app) is in its state. REASON_STATUS in labels.ts maps each reason to its status. */
export type StatsReason =
  // pending
  | 'not_run'
  | 'collecting'
  | 'no_files'
  // needs_setup (Apple)
  | 'admin_required'
  | 'reporting_role_required'
  // needs_setup (Google)
  | 'bucket_missing'
  | 'bucket_forbidden'
  | 'bucket_not_found'
  // error
  | 'report_not_found'
  | 'format'
  | 'store_error'
  | 'no_data_after_72h'
  /** error, derived in statsView only: computedAt older than 7 days (values kept) */
  | 'stale'
  // ok: that metric is n/a by design (Apple < 5 devices; Play month without an overview file)
  | 'below_threshold'
  | 'country_only';

export type StatsMetric = AppStatsDailyRow['metric'];
export type StatsSource = AppStatsDailyRow['source'];

/** One per-date value as an adapter returns it (dates in the report's time zone, 'YYYY-MM-DD'). */
export interface StatsDailyRow {
  metric: StatsMetric;
  date: string;
  value: number;
  /** Apple instance processingDate | GCS object generation */
  processingDate: string;
  source: StatsSource;
}

export interface DailyPoint {
  date: string;
  value: number;
}

export type AppleReportKind = 'downloads' | 'sessions';

/** app_stats.cursor (never queried): what the job needs to fetch incrementally. */
export interface StatsCursor {
  apple?: {
    requestId?: string;
    /** ms; when this tool created the request (drives collecting → no_data_after_72h) */
    requestedAt?: number;
    /** belongs to requestId */
    reportIds?: Partial<Record<AppleReportKind, string>>;
    /** ms; report ids older than 7 days are re-resolved */
    reportsResolvedAt?: number;
    /** belongs to requestId: instance id → processingDate of every ingested instance, pruned to 36 days */
    seen?: Partial<Record<AppleReportKind, Record<string, string>>>;
    /** the POST got 403 with this key (secretUpdatedAt ms); no scheduled re-POST until the secret changes */
    setupBlocked?: { secretUpdatedAt: number; at: number };
  };
  google?: {
    /** yyyyMM → the object and generation last ingested */
    months?: Record<string, { object: string; generation: string }>;
  };
}
