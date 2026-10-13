/**
 * Usage-stats wording and status rules (docs/design/stats.md §1, §2, §7). Labels and tooltips are verbatim from the
 * design (research: stats-definitions.md, apple-analytics-reports.md, google-play-reporting.md). Pure.
 */
import type { Store } from '@/lib/domain/types';
import type { StatsReason, StatsSource, StatsStatus } from './types';

export type StatsMetricKey = 'downloads' | 'active';

/** Exact labels (never "active users"; Apple and Google figures are never totalled). */
export const STATS_LABELS: Record<Store, Record<StatsMetricKey, string>> = {
  apple: { downloads: 'Downloads (30d)', active: 'Avg. daily active devices (30d)' },
  google: { downloads: 'Installs (30d)', active: 'Active devices (30d)' },
};

export const STATS_CARD_TITLE = 'Usage (last 30 days)';
export const REDOWNLOADS_LABEL = 'Redownloads (30d)';

export const STATS_TOOLTIPS: Record<Store, Record<StatsMetricKey, string>> = {
  apple: {
    downloads:
      'First-time downloads from the App Store (per Apple Account), last 30 complete days (UTC, ~2 day lag). Excludes redownloads, updates and restores.',
    active:
      'Average number of devices per day with at least one session, over the last 30 days. Not a unique count of devices in 30 days. Only users who opted in to share analytics are counted, so this undercounts. Hidden below 5 devices.',
  },
  google: {
    downloads:
      'New users who installed the app (Daily User Installs, Play Console statistics export), last 30 days of available data (Pacific Time, 3–7 days lag). Not comparable with Apple downloads.',
    active:
      'Devices that checked in with Google at least once in the past 30 days (Play Console export, up to 7 days lag). Counts devices, not people. Not comparable with App Store active devices.',
  },
};

/** Appended to the Google installs tooltip when the value was summed from the per-country file. */
export const PLAY_COUNTRY_SUFFIX = ' Summed from the per-country file.';

/** The tooltip of one metric, with the per-country note when it applies. */
export function statsTooltip(store: Store, metric: StatsMetricKey, source: StatsSource | null): string {
  const base = STATS_TOOLTIPS[store][metric];
  return store === 'google' && metric === 'downloads' && source === 'play_country' ? base + PLAY_COUNTRY_SUFFIX : base;
}

export const STATS_WINDOW_DAYS = 30;

/** "(n of 30 days)" when a window holds fewer than 30 days of data, else null. */
export function daysNote(days: number | null | undefined): string | null {
  if (days === null || days === undefined || days >= STATS_WINDOW_DAYS) return null;
  return `(${Math.max(0, days)} of ${STATS_WINDOW_DAYS} days)`;
}

/** Reason → the status it puts its metric (and, by severity, the app) in. */
export const REASON_STATUS: Record<StatsReason, StatsStatus> = {
  not_run: 'pending',
  collecting: 'pending',
  no_files: 'pending',
  admin_required: 'needs_setup',
  reporting_role_required: 'needs_setup',
  bucket_missing: 'needs_setup',
  bucket_forbidden: 'needs_setup',
  bucket_not_found: 'needs_setup',
  report_not_found: 'error',
  format: 'error',
  store_error: 'error',
  no_data_after_72h: 'error',
  stale: 'error',
  below_threshold: 'ok',
  country_only: 'ok',
};

/** Higher = more severe: needs_setup > error > pending > ok. */
export const STATUS_SEVERITY: Record<StatsStatus, number> = { ok: 0, pending: 1, error: 2, needs_setup: 3 };

/** Status of a metric with this reason (null reason = fine = ok). */
export function reasonStatus(reason: StatsReason | null | undefined): StatsStatus {
  return reason ? REASON_STATUS[reason] : 'ok';
}

/** The most severe of the given statuses ('ok' for none). */
export function worstStatus(statuses: readonly StatsStatus[]): StatsStatus {
  return statuses.reduce<StatsStatus>((worst, s) => (STATUS_SEVERITY[s] > STATUS_SEVERITY[worst] ? s : worst), 'ok');
}

/**
 * App status and reason from the two metric reasons: the most severe metric wins; on a tie the downloads reason is
 * reported. `reason` is null when the app is ok (an ok-status reason like below_threshold stays per metric only).
 */
export function combineReasons(
  downloadsReason: StatsReason | null,
  activeReason: StatsReason | null,
): { status: StatsStatus; reason: StatsReason | null } {
  const d = reasonStatus(downloadsReason);
  const a = reasonStatus(activeReason);
  const status = worstStatus([d, a]);
  if (status === 'ok') return { status, reason: null };
  return { status, reason: STATUS_SEVERITY[d] >= STATUS_SEVERITY[a] ? downloadsReason : activeReason };
}

/** Chip text for n/a values per status. */
export const STATUS_SHORT: Record<StatsStatus, string> = {
  ok: 'n/a',
  pending: 'pending',
  needs_setup: 'setup needed',
  error: 'error',
};

/** The "the API key needs the Admin role" hint (stats.md §3), also used by the account page. */
export const APPLE_ADMIN_HINT =
  'Creating the analytics report request needs an API key with the Admin role, once per app; afterwards Sales and Reports is enough. Replace the key with an Admin key of the same Issuer ID, then refresh the stats.';

/** Per reason: a short chip text and a one-sentence hint (chip title, pane alert). */
export const REASON_TEXT: Record<StatsReason, { short: string; hint: string }> = {
  not_run: { short: 'pending', hint: 'Usage stats have not been computed yet. They refresh once a day.' },
  collecting: {
    short: 'pending',
    hint: 'Apple is preparing the first analytics reports. Data usually arrives 1 to 2 days after setup.',
  },
  no_files: {
    short: 'pending',
    hint: 'No Play statistics export for this app in the bucket yet. Google posts the files with a 3 to 7 day delay.',
  },
  admin_required: { short: 'setup needed', hint: `The API key needs the Admin role. ${APPLE_ADMIN_HINT}` },
  reporting_role_required: {
    short: 'setup needed',
    hint: 'The API key cannot read analytics reports. It needs the Admin, Sales and Reports, or Finance role.',
  },
  bucket_missing: {
    short: 'setup needed',
    hint: 'Enter the Cloud Storage bucket id on the account page (Play Console › Download reports › Copy Cloud Storage URI).',
  },
  bucket_forbidden: {
    short: 'setup needed',
    hint: "The service account cannot read the bucket. In Play Console, give it 'View app information' set to Global.",
  },
  bucket_not_found: {
    short: 'setup needed',
    hint: 'The bucket does not exist. Check the bucket id (pubsite_prod_rev_…) on the account page.',
  },
  report_not_found: {
    short: 'error',
    hint: 'The expected Apple analytics report was not found, or more than one report matched.',
  },
  format: { short: 'error', hint: 'The report file does not have the expected columns.' },
  store_error: { short: 'error', hint: 'The store returned an error. See the details.' },
  no_data_after_72h: {
    short: 'error',
    hint: 'No analytics data 72 hours after the report request was created. Check the app in App Store Connect.',
  },
  stale: {
    short: 'stale',
    hint: 'Not refreshed successfully for more than 7 days. The values shown are from the last successful run.',
  },
  below_threshold: {
    short: 'below threshold',
    hint: 'Apple hides usage data below 5 devices (only users who opted in to share analytics are counted).',
  },
  country_only: {
    short: 'not in export',
    hint: 'The newest Play export has only the per-country file. Active devices are never summed across countries.',
  },
};

/** Help text of the Google bucket field (stats.md §6). */
export const BUCKET_HELP =
  "Play Console › Download reports › Copy Cloud Storage URI. The service account needs 'View app information' set to Global.";

/** Account-page note for Apple accounts (stats.md §7). */
export const APPLE_ACCOUNT_STATS_NOTE =
  'Creating the analytics report request needs the Admin role once per app; afterwards Sales and Reports is enough';

/** Replace-secret form note for Apple (stats.md §7). */
export const APPLE_REPLACE_KEY_NOTE = 'Same Issuer ID required; the Key ID may change (e.g. rotate to an Admin key)';
