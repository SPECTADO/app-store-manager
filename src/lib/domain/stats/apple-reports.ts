/**
 * Apple Analytics Reports: report selection and file parsing (docs/design/stats.md §4). Pure: no I/O, no clock.
 *
 * Report names are matched at runtime because the API `name` is a free string. Observed live on 2026-10-13
 * (docs/research/apple-analytics-reports.md "Live observations"): COMMERCE "App Downloads Standard" and APP_USAGE
 * "App Sessions Standard". The research guess "App Store Downloads" is still accepted by the pattern, but the
 * FRAMEWORK_USAGE decoy "App Sessions Context" never matches, because the category is checked first.
 */
import type { StoreErrorJson } from '@/lib/stores/errors';
import { isIsoDate } from './dates';
import { type Table, columnIndex, missingColumns, toInt } from './delimited';
import type { AppleReportKind, StatsDailyRow, StatsReason } from './types';

export interface AppleReportRef {
  id: string;
  name: string;
  category: string;
}

export type PickReportResult = { id: string } | { error: 'report_not_found' | 'report_ambiguous'; candidates: string[] };

/** The category each report must have (filter[category] value of the reports list). */
export const APPLE_REPORT_CATEGORY: Record<AppleReportKind, 'COMMERCE' | 'APP_USAGE'> = {
  downloads: 'COMMERCE',
  sessions: 'APP_USAGE',
};

const NAME_PATTERN: Record<AppleReportKind, RegExp> = {
  downloads: /^app (store )?downloads?\b/i,
  sessions: /^app sessions\b/i,
};
const STANDARD = /\bstandard\b/i;
/** Detailed reports add privacy noise and drop rows below 5 users: never picked, even as the only candidate. */
const DETAILED = /\bdetailed\b/i;

/**
 * Picks the report of `kind`: category first, then the name pattern. Exactly one "Standard" candidate wins;
 * without one, a single candidate that is not "Detailed" wins (a future rename without the suffix). Anything else
 * fails closed: no usable candidate → report_not_found, several → report_ambiguous. `candidates` lists the names
 * that matched category + pattern, for the log.
 */
export function pickReport(reports: readonly AppleReportRef[], kind: AppleReportKind): PickReportResult {
  const category = APPLE_REPORT_CATEGORY[kind];
  const matching = reports.filter((r) => r.category.trim().toUpperCase() === category && NAME_PATTERN[kind].test(r.name.trim()));
  const candidates = matching.map((r) => r.name);
  const standard = matching.filter((r) => STANDARD.test(r.name));
  if (standard.length === 1 && standard[0]) return { id: standard[0].id };
  if (standard.length > 1) return { error: 'report_ambiguous', candidates };
  const usable = matching.filter((r) => !DETAILED.test(r.name));
  if (usable.length === 1 && usable[0]) return { id: usable[0].id };
  return { error: usable.length > 1 ? 'report_ambiguous' : 'report_not_found', candidates };
}

// ── report outcome errors (AppleReportOutcome.error) ───────────────────────────────────────────────────────

/** `StoreErrorJson.code` of a per-report outcome error. */
export const APPLE_REPORT_ERROR = {
  notFound: 'REPORT_NOT_FOUND',
  ambiguous: 'REPORT_AMBIGUOUS',
  format: 'REPORT_FORMAT',
} as const;

/**
 * The metric reason of a per-report outcome error: REPORT_NOT_FOUND / REPORT_AMBIGUOUS → report_not_found,
 * REPORT_FORMAT → format; null for any other code.
 */
export function appleReportReason(error: Pick<StoreErrorJson, 'code'>): Extract<StatsReason, 'report_not_found' | 'format'> | null {
  switch (error.code) {
    case APPLE_REPORT_ERROR.notFound:
    case APPLE_REPORT_ERROR.ambiguous:
      return 'report_not_found';
    case APPLE_REPORT_ERROR.format:
      return 'format';
    default:
      return null;
  }
}

const KIND_LABEL: Record<AppleReportKind, string> = { downloads: 'App Downloads', sessions: 'App Sessions' };

/** The StoreErrorJson of a pickReport failure (kind not_found; candidates in the details). */
export function reportPickError(kind: AppleReportKind, pick: Extract<PickReportResult, { error: string }>): StoreErrorJson {
  const ambiguous = pick.error === 'report_ambiguous';
  const message = ambiguous
    ? `Several ${KIND_LABEL[kind]} reports match; none was picked`
    : `No ${KIND_LABEL[kind]} Standard report found for this request`;
  const code = ambiguous ? APPLE_REPORT_ERROR.ambiguous : APPLE_REPORT_ERROR.notFound;
  const candidates = pick.candidates.length ? pick.candidates.join(', ') : 'none';
  return {
    kind: 'not_found',
    store: 'apple',
    op: 'fetchStats',
    message,
    code,
    details: [{ code, detail: message }, { title: 'Candidates', detail: candidates }],
  };
}

/** The StoreErrorJson of a report file without the needed columns (kind unknown, code REPORT_FORMAT). */
export function reportFormatError(kind: AppleReportKind, missing: readonly string[]): StoreErrorJson {
  const message = `The ${KIND_LABEL[kind]} report has an unexpected format (missing: ${missing.join(', ')})`;
  return {
    kind: 'unknown',
    store: 'apple',
    op: 'fetchStats',
    message,
    code: APPLE_REPORT_ERROR.format,
    details: [{ code: APPLE_REPORT_ERROR.format, detail: message }],
  };
}

// ── file parsing ───────────────────────────────────────────────────────────────────────────────────────────

const COL = {
  date: 'Date',
  app: 'App Apple Identifier',
  type: 'Download Type',
  counts: 'Counts',
  devices: 'Unique Devices',
} as const;

export const APPLE_DOWNLOADS_COLUMNS: readonly string[] = [COL.date, COL.type, COL.counts];
export const APPLE_SESSIONS_COLUMNS: readonly string[] = [COL.date, COL.devices];

const FIRST_TIME = 'first-time download';
const REDOWNLOAD = 'redownload';
/** Download types we read but do not count (Apple glossary); anything else is reported in unknownTypes. */
const IGNORED_TYPES: readonly string[] = ['manual update', 'auto-update', 'restore'];

/** 'YYYY-MM-DD' (an ISO date-time is cut to its date); null for anything else. */
function cellDate(cell: string | undefined): string | null {
  const s = (cell ?? '').trim().slice(0, 10);
  return isIsoDate(s) ? s : null;
}

/** Rows of `appId` only, when the file has an App Apple Identifier column (a file without it is one app's). */
function appFilter(t: Table, appId: string): (row: string[]) => boolean {
  const i = columnIndex(t, COL.app);
  if (i === -1) return () => true;
  return (row) => (row[i] ?? '').trim() === appId;
}

export interface AppleDownloadsParsed {
  byDate: Map<string, { firstTime: number; redownload: number }>;
  /** Download Type (as written) → summed Counts of rows with a type we do not know; logged, never counted */
  unknownTypes: Record<string, number>;
  /** rows of the app skipped for an invalid Date or Counts */
  invalidRows: number;
}

export type ParseError = { error: 'format'; missing: string[] };

/**
 * App Downloads Standard: Σ Counts per Date of `lower(Download Type)` = 'first-time download' and 'redownload'.
 * Updates and restores are skipped; unknown types are summed in `unknownTypes`. A date of the app with only
 * other types still gets an entry (zeros).
 */
export function parseAppleDownloads(t: Table, appId: string): AppleDownloadsParsed | ParseError {
  const missing = missingColumns(t, APPLE_DOWNLOADS_COLUMNS);
  if (missing.length) return { error: 'format', missing };
  const iDate = columnIndex(t, COL.date);
  const iType = columnIndex(t, COL.type);
  const iCounts = columnIndex(t, COL.counts);
  const ofApp = appFilter(t, appId);
  const byDate = new Map<string, { firstTime: number; redownload: number }>();
  const unknownTypes: Record<string, number> = {};
  let invalidRows = 0;
  for (const row of t.rows) {
    if (!ofApp(row)) continue;
    const date = cellDate(row[iDate]);
    const counts = toInt(row[iCounts]);
    if (date === null || counts === null) {
      invalidRows += 1;
      continue;
    }
    const entry = byDate.get(date) ?? { firstTime: 0, redownload: 0 };
    byDate.set(date, entry);
    const rawType = (row[iType] ?? '').trim();
    const type = rawType.toLowerCase();
    if (type === FIRST_TIME) entry.firstTime += counts;
    else if (type === REDOWNLOAD) entry.redownload += counts;
    else if (!IGNORED_TYPES.includes(type)) unknownTypes[rawType] = (unknownTypes[rawType] ?? 0) + counts;
  }
  return { byDate, unknownTypes, invalidRows };
}

export interface AppleSessionsParsed {
  /** Date → Σ Unique Devices over the app's rows (a device in several rows is counted in each) */
  byDate: Map<string, number>;
  invalidRows: number;
}

/** App Sessions Standard: Σ Unique Devices per Date. No rows (below the 5-device threshold) → empty map. */
export function parseAppleSessions(t: Table, appId: string): AppleSessionsParsed | ParseError {
  const missing = missingColumns(t, APPLE_SESSIONS_COLUMNS);
  if (missing.length) return { error: 'format', missing };
  const iDate = columnIndex(t, COL.date);
  const iDevices = columnIndex(t, COL.devices);
  const ofApp = appFilter(t, appId);
  const byDate = new Map<string, number>();
  let invalidRows = 0;
  for (const row of t.rows) {
    if (!ofApp(row)) continue;
    const date = cellDate(row[iDate]);
    const devices = toInt(row[iDevices]);
    if (date === null || devices === null) {
      invalidRows += 1;
      continue;
    }
    byDate.set(date, (byDate.get(date) ?? 0) + devices);
  }
  return { byDate, invalidRows };
}

// ── instances → daily rows ─────────────────────────────────────────────────────────────────────────────────

/** The daily rows of one parsed instance (all segments already summed per Date). */
export function downloadsRows(byDate: AppleDownloadsParsed['byDate'], processingDate: string): StatsDailyRow[] {
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([date, v]) => [
      { metric: 'apple_first_time_downloads' as const, date, value: v.firstTime, processingDate, source: 'apple_analytics' as const },
      { metric: 'apple_redownloads' as const, date, value: v.redownload, processingDate, source: 'apple_analytics' as const },
    ]);
}

export function sessionsRows(byDate: AppleSessionsParsed['byDate'], processingDate: string): StatsDailyRow[] {
  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, value]) => ({ metric: 'apple_active_devices' as const, date, value, processingDate, source: 'apple_analytics' as const }));
}

/** Instances in processing order: processingDate, then id, ascending (the later one wins a Date). */
export function compareInstances(a: { id: string; processingDate: string }, b: { id: string; processingDate: string }): number {
  return a.processingDate.localeCompare(b.processingDate) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * Rows of several instances, given in processing order: per (metric, Date) the row of the latest instance wins
 * (Apple: never add a Date across instances). Same rule as the job's upsert (`excluded.processing_date >=`).
 */
export function latestRows(rowsInProcessingOrder: readonly StatsDailyRow[]): StatsDailyRow[] {
  const byKey = new Map<string, StatsDailyRow>();
  for (const r of rowsInProcessingOrder) {
    const key = `${r.metric}|${r.date}`;
    const prev = byKey.get(key);
    if (!prev || r.processingDate >= prev.processingDate) byKey.set(key, r);
  }
  return [...byKey.values()].sort((a, b) => a.metric.localeCompare(b.metric) || a.date.localeCompare(b.date));
}
