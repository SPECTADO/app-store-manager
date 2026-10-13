/**
 * Calendar helpers for usage stats (docs/design/stats.md §4). Pure: time is a parameter (no Date.now()). Dates are
 * 'YYYY-MM-DD' strings; Apple reports are UTC, the Play export is Pacific Time.
 */

const DAY_MS = 86_400_000;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parses 'YYYY-MM-DD' as UTC midnight (ms); throws on anything else, including impossible dates. */
export function parseDate(date: string): number {
  const m = ISO_DATE.exec(date);
  if (!m) throw new Error(`Invalid date '${date}' (expected YYYY-MM-DD)`);
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (formatUtc(ms) !== date) throw new Error(`Invalid date '${date}'`);
  return ms;
}

export function isIsoDate(value: string): boolean {
  try {
    parseDate(value);
    return true;
  } catch {
    return false;
  }
}

function formatUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 'YYYY-MM-DD' of the instant in UTC. */
export function utcDate(nowMs: number): string {
  return formatUtc(nowMs);
}

const PT_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** 'YYYY-MM-DD' of the instant in America/Los_Angeles (DST-aware via Intl). */
export function ptDate(nowMs: number): string {
  const parts = PT_FORMAT.formatToParts(new Date(nowMs));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Calendar arithmetic on a 'YYYY-MM-DD' date (n may be negative). */
export function addDays(date: string, n: number): string {
  return formatUtc(parseDate(date) + n * DAY_MS);
}

/** Whole days from `from` to `to` (to − from); negative when `to` is earlier. */
export function diffDays(from: string, to: string): number {
  return Math.round((parseDate(to) - parseDate(from)) / DAY_MS);
}

/** 'yyyyMM' of a 'YYYY-MM-DD' date. */
export function monthOf(date: string): string {
  parseDate(date);
  return date.slice(0, 4) + date.slice(5, 7);
}

/** The Play export months (yyyyMM) covering [todayPt − 40 days, todayPt], newest first. */
export function playMonths(todayPt: string): string[] {
  const end = parseDate(todayPt);
  const first = monthOf(addDays(todayPt, -40));
  const out: string[] = [];
  let y = new Date(end).getUTCFullYear();
  let m = new Date(end).getUTCMonth() + 1;
  for (;;) {
    const ym = `${y}${String(m).padStart(2, '0')}`;
    out.push(ym);
    if (ym <= first) break;
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  return out;
}
