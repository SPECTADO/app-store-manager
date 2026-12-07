/**
 * View model of the usage stats (docs/design/stats.md §7). Pure: time is a parameter, formatting is `en`.
 * Pages read `app_stats` only; this turns one row (or none) into what the dashboard cell and the product pane show.
 */
import type { AppStatsRow } from '@/db/schema';
import type { SnapshotError, Store } from '@/lib/domain/types';
import {
  REASON_TEXT,
  REDOWNLOADS_LABEL,
  STATS_LABELS,
  STATS_WINDOW_DAYS,
  STATUS_SEVERITY,
  combineReasons,
  daysNote,
  reasonStatus,
  statsTooltip,
} from './labels';
import type { StatsMetricKey } from './labels';
import type { StatsReason, StatsStatus } from './types';

/** Research: alert after more than 7 days without a successful poll. */
export const STATS_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** The columns of `app_stats` the UI needs (everything but the never-queried `cursor`). */
export type StatsRowInput = Pick<
  AppStatsRow,
  | 'status'
  | 'reason'
  | 'downloadsReason'
  | 'activeReason'
  | 'downloads30d'
  | 'downloadsDays'
  | 'downloadsAsOf'
  | 'redownloads30d'
  | 'activeDevices'
  | 'activeDays'
  | 'activeAsOf'
  | 'source'
  | 'error'
  | 'computedAt'
  | 'attemptedAt'
>;

export interface StatsReasonView {
  reason: StatsReason;
  status: StatsStatus;
  /** chip text: "pending", "setup needed", "error", "stale", ... */
  short: string;
  /** one sentence: chip title and pane alert */
  hint: string;
}

export interface StatsMetricView {
  key: StatsMetricKey;
  /** exact label (stats.md §1) */
  label: string;
  /** tooltip text (stats.md §1) */
  tooltip: string;
  /** formatted number ("12,345") or 'n/a' */
  value: string;
  /** the raw number behind `value` (dashboard sort); null = n/a */
  count: number | null;
  /** window end 'YYYY-MM-DD' */
  asOf: string | null;
  /** "Oct 11" */
  asOfText: string | null;
  days: number | null;
  /** "(n of 30 days)" when partial */
  daysNote: string | null;
  /** chip title for the value: tooltip + as-of and window length */
  title: string;
  reason?: StatsReasonView;
}

export interface StatsView {
  /** false = STATS_ENABLED is off: every component renders nothing */
  enabled: boolean;
  store: Store;
  /** most severe metric state, after the stale rule */
  status: StatsStatus;
  /** reason of that state; null when ok */
  reason: StatsReason | null;
  /** hint of `reason` (pane alert) */
  hint: string | null;
  downloads: StatsMetricView;
  active: StatsMetricView;
  /** Apple only: "12" for "Redownloads (30d)" */
  redownloads: string | null;
  redownloadsLabel: string;
  /** last successful computation, ms */
  computedAt: number | null;
  stale: boolean;
  error: SnapshotError | null;
}

const nf = new Intl.NumberFormat('en');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 'YYYY-MM-DD' → "Oct 11"; anything else is returned as is. */
export function formatAsOf(date: string | null): string | null {
  if (!date) return null;
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(date);
  const month = m ? MONTHS[Number(m[1]) - 1] : undefined;
  return m && month ? `${month} ${Number(m[2])}` : date;
}

export function formatCount(n: number): string {
  return nf.format(n);
}

/** computedAt older than 7 days (a row never computed is "pending", not stale). */
export function isStale(computedAt: Date | number | null | undefined, nowMs: number): boolean {
  if (computedAt === null || computedAt === undefined) return false;
  const ms = typeof computedAt === 'number' ? computedAt : computedAt.getTime();
  return ms < nowMs - STATS_STALE_AFTER_MS;
}

function reasonView(reason: StatsReason): StatsReasonView {
  const t = REASON_TEXT[reason];
  return { reason, status: reasonStatus(reason), short: t.short, hint: t.hint };
}

/** Stale replaces only the mild states: a needs_setup or error reason is more useful than "stale". */
function withStale(reason: StatsReason | null, stale: boolean): StatsReason | null {
  if (!stale) return reason;
  if (reason && STATUS_SEVERITY[reasonStatus(reason)] >= STATUS_SEVERITY.error) return reason;
  return 'stale';
}

function metric(
  key: StatsMetricKey,
  store: Store,
  value: number | null,
  asOf: string | null,
  days: number | null,
  reason: StatsReason | null,
  source: StatsRowInput['source'],
): StatsMetricView {
  const tooltip = statsTooltip(store, key, source);
  const asOfText = formatAsOf(asOf);
  const hasValue = value !== null;
  const note = hasValue ? daysNote(days) : null;
  const window = hasValue && asOfText ? ` As of ${asOfText}${days !== null ? `, ${days} of ${STATS_WINDOW_DAYS} days` : ''}.` : '';
  return {
    key,
    label: STATS_LABELS[store][key],
    tooltip,
    value: hasValue ? formatCount(value) : 'n/a',
    count: hasValue ? value : null,
    asOf: hasValue ? asOf : null,
    asOfText: hasValue ? asOfText : null,
    days: hasValue ? days : null,
    daysNote: note,
    title: tooltip + window,
    ...(reason ? { reason: reasonView(reason) } : {}),
  };
}

/**
 * The stats of one store app. `row` null = never run (`not_run`, "n/a · pending"). A metric keeps its last value
 * when it has one, whatever its reason says (errors never erase values); a successful poll older than 7 days adds
 * the `stale` reason to both metrics.
 */
export function statsView(row: StatsRowInput | null, store: Store, enabled: boolean, nowMs: number): StatsView {
  const stale = row ? isStale(row.computedAt, nowMs) : false;
  const dReason = withStale(row ? row.downloadsReason : 'not_run', stale);
  const aReason = withStale(row ? row.activeReason : 'not_run', stale);
  const { status, reason } = combineReasons(dReason, aReason);
  const downloads = metric(
    'downloads',
    store,
    row?.downloads30d ?? null,
    row?.downloadsAsOf ?? null,
    row?.downloadsDays ?? null,
    dReason,
    row?.source ?? null,
  );
  const active = metric(
    'active',
    store,
    row?.activeDevices ?? null,
    row?.activeAsOf ?? null,
    row?.activeDays ?? null,
    aReason,
    row?.source ?? null,
  );
  return {
    enabled,
    store,
    status,
    reason,
    hint: reason ? REASON_TEXT[reason].hint : null,
    downloads,
    active,
    redownloads: store === 'apple' && row?.redownloads30d != null ? formatCount(row.redownloads30d) : null,
    redownloadsLabel: REDOWNLOADS_LABEL,
    computedAt: row?.computedAt ? row.computedAt.getTime() : null,
    stale,
    error: row?.error ?? null,
  };
}

/** What the health card shows about the stats job (S3's health service fills it from `runtime().stats`). */
export interface StatsHealth {
  enabled: boolean;
  running: boolean;
  lastStart: number | null;
  lastEnd: number | null;
  lastCounts: { ok: number; pending: number; needsSetup: number; error: number; deferred: number; skipped: number } | null;
  nextRun: number | null;
  /** apps whose last successful computation is older than 7 days */
  staleApps: number;
  /** STATS_CRON */
  cron?: string;
}

/** Apps with a successful computation older than 7 days (the health card's "stale" count). */
export function countStale(computedAts: readonly (Date | number | null)[], nowMs: number): number {
  return computedAts.filter((c) => isStale(c, nowMs)).length;
}
