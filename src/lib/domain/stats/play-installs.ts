import { isIsoDate } from './dates';
import { type Table, columnIndex, missingColumns, toInt } from './delimited';

/**
 * Play statistics export, installs CSV (docs/design/stats.md §1, §4; google-play-reporting.md §2 and gap fills).
 * Pure. Columns are found by name. Only `Daily User Installs` is ever summed across rows of one date (a flow
 * column); `Installs on active devices` is a stock (devices that checked in during the past 30 days) and is read
 * from the overview file only, never summed across countries.
 *
 * - `overview`: one row per date; a repeated date replaces the earlier row.
 * - `country`: one row per date and country; installs summed per date (a repeated date + country replaces the
 *   earlier row first), `activeDevices` always null (the job reports it as n/a `country_only`). The `Country`
 *   column is required here: without it the rows of a date could not be summed (format error, never a guess).
 * - A `Package Name` column, when present, filters rows to `pkg` (case-insensitive).
 * - An unusable Date or a non-integer metric cell → `{ error: 'format', missing: [column] }` (fail closed, never a
 *   wrong number). An empty metric cell means "no value": a date without any installs value is left out (missing,
 *   not 0); an empty active-devices cell gives null.
 */

export const PLAY_DATE = 'Date';
export const PLAY_PACKAGE = 'Package Name';
export const PLAY_COUNTRY = 'Country';
export const PLAY_USER_INSTALLS = 'Daily User Installs';
export const PLAY_ACTIVE_DEVICES = 'Installs on active devices';

const REQUIRED = [PLAY_DATE, PLAY_USER_INSTALLS, PLAY_ACTIVE_DEVICES] as const;
/** The country file also needs its Country column: without it the per-country rows of a date cannot be told apart. */
const REQUIRED_COUNTRY = [...REQUIRED, PLAY_COUNTRY] as const;

export type PlayInstallsFile = 'overview' | 'country';

export interface PlayInstallsDay {
  /** 'YYYY-MM-DD', Pacific Time */
  date: string;
  userInstalls: number;
  /** overview only; null for country files and for an empty cell */
  activeDevices: number | null;
}

export type PlayInstallsResult = { days: PlayInstallsDay[] } | { error: 'format'; missing: string[] };

/** A cell: undefined/empty → 'empty', strict integer → number, anything else → 'invalid'. */
function cellInt(cell: string | undefined): number | 'empty' | 'invalid' {
  if (cell === undefined || cell.trim() === '') return 'empty';
  const n = toInt(cell);
  return n === null || n < 0 ? 'invalid' : n;
}

export function parsePlayInstalls(t: Table, pkg: string, file: PlayInstallsFile): PlayInstallsResult {
  const missing = missingColumns(t, file === 'country' ? REQUIRED_COUNTRY : REQUIRED);
  if (missing.length) return { error: 'format', missing };
  const iDate = columnIndex(t, PLAY_DATE);
  const iPkg = columnIndex(t, PLAY_PACKAGE);
  const iCountry = columnIndex(t, PLAY_COUNTRY);
  const iInstalls = columnIndex(t, PLAY_USER_INSTALLS);
  const iActive = columnIndex(t, PLAY_ACTIVE_DEVICES);
  const wantedPkg = pkg.trim().toLowerCase();

  // date → (row key → values); the row key is the country for country files, '' for the overview
  const byDate = new Map<string, Map<string, { installs: number | null; active: number | null }>>();
  for (const row of t.rows) {
    if (row.every((c) => c.trim() === '')) continue;
    if (iPkg !== -1 && (row[iPkg] ?? '').trim().toLowerCase() !== wantedPkg) continue;
    const date = (row[iDate] ?? '').trim();
    if (!isIsoDate(date)) return { error: 'format', missing: [PLAY_DATE] };
    const installs = cellInt(row[iInstalls]);
    if (installs === 'invalid') return { error: 'format', missing: [PLAY_USER_INSTALLS] };
    const active = file === 'overview' ? cellInt(row[iActive]) : 'empty';
    if (active === 'invalid') return { error: 'format', missing: [PLAY_ACTIVE_DEVICES] };
    const key = file === 'country' ? (row[iCountry] ?? '').trim().toUpperCase() : '';
    let rows = byDate.get(date);
    if (!rows) {
      rows = new Map();
      byDate.set(date, rows);
    }
    rows.set(key, { installs: installs === 'empty' ? null : installs, active: active === 'empty' ? null : active });
  }

  const days: PlayInstallsDay[] = [];
  for (const date of [...byDate.keys()].sort((a, b) => a.localeCompare(b))) {
    const rows = [...(byDate.get(date)?.values() ?? [])];
    const counted = rows.filter((r) => r.installs !== null);
    if (counted.length === 0) continue; // no installs value on this date: the date is missing, not 0
    const userInstalls = counted.reduce((sum, r) => sum + (r.installs ?? 0), 0);
    const activeDevices = file === 'overview' ? (rows[0]?.active ?? null) : null;
    days.push({ date, userInstalls, activeDevices });
  }
  return { days };
}
