/**
 * The four usage numbers from per-date points (docs/design/stats.md §1, §4). Pure: time is a parameter, no I/O.
 *
 * Apple (UTC): downloads = Σ first-time downloads over the 30 dates ending min(todayUTC−2, maxPD−2, newest date);
 * active = rounded mean over the dates present of the daily Unique Devices sums, 30 dates ending
 * min(todayUTC−5, maxPD−5, newest date); a missing date is missing, not 0. `maxPD` is the newest ingested
 * processingDate of that report, so a run before today's instance never counts the provisional date.
 * Google (PT): installs = Σ Daily User Installs over the 30 dates ending at the newest date; active = the
 * "Installs on active devices" value on that same date (overview file only; country-only → n/a country_only).
 */
import { addDays, utcDate } from './dates';
import { STATS_WINDOW_DAYS } from './labels';
import type { AppleReportKind, DailyPoint, StatsReason, StatsSource } from './types';

export interface StatsSummary {
  downloads30d: number | null;
  downloadsDays: number;
  downloadsAsOf: string | null;
  redownloads30d: number | null;
  activeDevices: number | null;
  activeDays: number;
  activeAsOf: string | null;
  downloadsReason: StatsReason | null;
  activeReason: StatsReason | null;
}

/** Apple lags (stats.md §1): downloads are complete after 2 days, sessions after 5. */
export const APPLE_DOWNLOADS_LAG_DAYS = 2;
export const APPLE_SESSIONS_LAG_DAYS = 5;

const EMPTY: StatsSummary = {
  downloads30d: null,
  downloadsDays: 0,
  downloadsAsOf: null,
  redownloads30d: null,
  activeDevices: null,
  activeDays: 0,
  activeAsOf: null,
  downloadsReason: null,
  activeReason: null,
};

/** Per-date sums (a date listed twice is added; callers pass one point per date). */
function byDate(points: readonly DailyPoint[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const p of points) m.set(p.date, (m.get(p.date) ?? 0) + p.value);
  return m;
}

function newest(dates: Iterable<string>): string | null {
  let best: string | null = null;
  for (const d of dates) if (best === null || d > best) best = d;
  return best;
}

function oldest(dates: Iterable<string>): string | null {
  let best: string | null = null;
  for (const d of dates) if (best === null || d < best) best = d;
  return best;
}

const minDate = (...dates: (string | null | undefined)[]): string | null =>
  dates.reduce<string | null>((min, d) => (d && (min === null || d < min) ? d : min), null);

/** The 30-date window [end−29, end]. */
function windowStart(end: string): string {
  return addDays(end, -(STATS_WINDOW_DAYS - 1));
}

/** Number of calendar dates in [from, to] (0 when from > to). */
function datesBetween(from: string, to: string): number {
  if (from > to) return 0;
  let n = 0;
  for (let d = from; d <= to && n <= STATS_WINDOW_DAYS; d = addDays(d, 1)) n += 1;
  return n;
}

/** The newest processingDate ('YYYY-MM-DD…') as a date, or null. */
function processingDay(pd: string | undefined): string | null {
  return pd ? pd.slice(0, 10) : null;
}

export interface AppleSummaryInput {
  firstTime: DailyPoint[];
  redownloads: DailyPoint[];
  active: DailyPoint[];
  /** newest ingested processingDate per report (absent = no cap from it) */
  maxProcessing: Partial<Record<AppleReportKind, string>>;
  /** the sessions report was read without error and Apple delivered at least one instance of it */
  sessionsOk: boolean;
  /** first date of any Apple data for this app; window dates from here on without a downloads row count as 0 */
  firstDataDate: string | null;
  nowMs: number;
}

/**
 * Apple summary. Each window ends at min(cap, newest date with a point), where cap = min(todayUTC−lag, maxPD−lag):
 * a point after the cap (provisional) pulls the end only up to the cap, never back to an older date.
 *
 * Downloads: Apple omits zero rows, so a window date since the first data date without a row is 0. A delivered
 * report (maxPD known) whose rows are all after the cap, or that has no row at all, is 0 as of the cap once data is
 * known on or before the cap (firstDataDate); downloadsDays counts the window dates since the first data date.
 * Active devices: a missing date is missing (not 0); activeDays counts the dates present. No point in the window
 * (only provisional ones) → `below_threshold` when the sessions report is delivered and data is known on or before
 * the cap, else `collecting`; no rows at all → `below_threshold` when delivered.
 * Otherwise a metric without a value is `collecting` (points only after the cap, nothing known before) or null
 * without a reason (no data yet: the job decides collecting / no_data_after_72h).
 */
export function summarizeApple(s: AppleSummaryInput): StatsSummary {
  const today = utcDate(s.nowMs);
  const out: StatsSummary = { ...EMPTY };

  // Downloads (first-time; redownloads in the same window as detail)
  const first = byDate(s.firstTime);
  const re = byDate(s.redownloads);
  const downloadDates = [...first.keys(), ...re.keys()];
  const pdDownloads = processingDay(s.maxProcessing.downloads);
  const downloadsCap = minDate(
    addDays(today, -APPLE_DOWNLOADS_LAG_DAYS),
    pdDownloads ? addDays(pdDownloads, -APPLE_DOWNLOADS_LAG_DAYS) : null,
  ) as string;
  const newestDownload = newest(downloadDates);
  // No row at all from a delivered report: zero downloads up to the cap, not "no data"
  const downloadsEnd = newestDownload !== null ? minDate(downloadsCap, newestDownload) : pdDownloads ? downloadsCap : null;
  // first date known for this app; nothing known on or before the end → nothing to count yet
  const since = minDate(s.firstDataDate, oldest(downloadDates));
  if (downloadsEnd === null || since === null || since > downloadsEnd) {
    if (downloadDates.length > 0) out.downloadsReason = 'collecting';
  } else {
    const end = downloadsEnd;
    const start = windowStart(end);
    let sum = 0;
    let reSum = 0;
    for (const [d, v] of first) if (d >= start && d <= end) sum += v;
    for (const [d, v] of re) if (d >= start && d <= end) reSum += v;
    out.downloads30d = sum;
    out.redownloads30d = reSum;
    out.downloadsAsOf = end;
    out.downloadsDays = datesBetween(since > start ? since : start, end);
  }

  // Active devices (daily average over the dates present)
  const active = byDate(s.active);
  if (active.size === 0) {
    out.activeReason = s.sessionsOk ? 'below_threshold' : null;
  } else {
    const pd = processingDay(s.maxProcessing.sessions);
    const cap = minDate(
      addDays(today, -APPLE_SESSIONS_LAG_DAYS),
      pd ? addDays(pd, -APPLE_SESSIONS_LAG_DAYS) : null,
    ) as string;
    const end = minDate(cap, newest(active.keys())) as string;
    const start = windowStart(end);
    const values = [...active].filter(([d]) => d >= start && d <= end).map(([, v]) => v);
    if (values.length === 0) {
      // every point is provisional (after the cap): below the threshold on the cap dates if data was known by then
      const since = minDate(s.firstDataDate, oldest(active.keys()));
      out.activeReason = s.sessionsOk && since !== null && since <= end ? 'below_threshold' : 'collecting';
    } else {
      out.activeDevices = Math.round(values.reduce((a, b) => a + b, 0) / values.length);
      out.activeDays = values.length;
      out.activeAsOf = end;
    }
  }
  return out;
}

export interface PlaySummaryInput {
  installs: DailyPoint[];
  active: DailyPoint[];
  /** file kind of the newest month (play_country → active n/a country_only) */
  source: StatsSource | null;
}

/**
 * Google summary: installs summed over the 30 dates ending at the newest installs date; active devices only from
 * a point on that same date (a stock value, never summed). No installs at all → both null without a reason (the job
 * decides no_files).
 */
export function summarizePlay(s: PlaySummaryInput): StatsSummary {
  const out: StatsSummary = { ...EMPTY };
  const installs = byDate(s.installs);
  const end = newest(installs.keys());
  if (s.source === 'play_country') out.activeReason = 'country_only';
  if (end === null) return out;
  const start = windowStart(end);
  let sum = 0;
  let days = 0;
  for (const [d, v] of installs) {
    if (d >= start && d <= end) {
      sum += v;
      days += 1;
    }
  }
  out.downloads30d = sum;
  out.downloadsDays = days;
  out.downloadsAsOf = end;
  if (s.source !== 'play_country') {
    const value = byDate(s.active).get(end);
    if (value !== undefined) {
      out.activeDevices = value;
      // a stock value that already covers the past 30 days: no "(n of 30 days)" note
      out.activeDays = STATS_WINDOW_DAYS;
      out.activeAsOf = end;
    }
  }
  return out;
}
