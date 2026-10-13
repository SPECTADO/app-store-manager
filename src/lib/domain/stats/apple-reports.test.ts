import { describe, expect, it } from 'vitest';
import { parseDelimited } from '@/lib/domain/stats/delimited';
import { decodeText } from '@/lib/domain/stats/decode';
import { FIXTURE_ENCODINGS, statsFixtureBytes, statsFixtureJson, statsFixtureText } from '@/test/stats-fixtures';
import {
  APPLE_REPORT_ERROR,
  type AppleReportRef,
  appleReportReason,
  compareInstances,
  downloadsRows,
  latestRows,
  parseAppleDownloads,
  parseAppleSessions,
  pickReport,
  reportFormatError,
  reportPickError,
  sessionsRows,
} from './apple-reports';
import type { StatsDailyRow } from './types';

const REQ = '7d2f1b80-5c3e-4a8e-9a51-3c0d1e2f4a6b';
const APP = '1500000001';

interface ReportsPage {
  data: { id: string; attributes: { name: string; category: string } }[];
}
const page = statsFixtureJson<ReportsPage>('apple', 'reports-page.json');
const ALL: AppleReportRef[] = page.data.map((r) => ({ id: r.id, ...r.attributes }));
const byCategory = (c: string) => ALL.filter((r) => r.category === c);
const ref = (n: number, name: string, category: string): AppleReportRef => ({ id: `r${n}-${REQ}`, name, category });

describe('pickReport (stats.md §4, on reports-page.json)', () => {
  it('the page is the observed one: ~190 reports, real names, no "App Store Downloads"', () => {
    expect(ALL.length).toBe(190);
    expect(ALL.some((r) => /app store downloads/i.test(r.name))).toBe(false);
    expect(ALL.find((r) => r.name === 'App Sessions Context')?.category).toBe('FRAMEWORK_USAGE');
  });

  it('unfiltered page: the observed Standard names win', () => {
    expect(pickReport(ALL, 'downloads')).toEqual({ id: `r12-${REQ}` });
    expect(pickReport(ALL, 'sessions')).toEqual({ id: `r25-${REQ}` });
  });

  it('filtered by category (COMMERCE / APP_USAGE) picks the same ids', () => {
    expect(pickReport(byCategory('COMMERCE'), 'downloads')).toEqual({ id: `r12-${REQ}` });
    expect(pickReport(byCategory('APP_USAGE'), 'sessions')).toEqual({ id: `r25-${REQ}` });
  });

  it('a category filter of the wrong kind finds nothing', () => {
    expect(pickReport(byCategory('APP_USAGE'), 'downloads')).toMatchObject({ error: 'report_not_found' });
    expect(pickReport(byCategory('COMMERCE'), 'sessions')).toMatchObject({ error: 'report_not_found' });
  });

  it('App Sessions Context (FRAMEWORK_USAGE) never matches, also unfiltered', () => {
    const decoyStandard = ref(64, 'App Sessions Context Standard', 'FRAMEWORK_USAGE');
    expect(pickReport([decoyStandard], 'sessions')).toEqual({ error: 'report_not_found', candidates: [] });
    expect(pickReport(byCategory('FRAMEWORK_USAGE'), 'sessions')).toEqual({ error: 'report_not_found', candidates: [] });
    const withoutStandard = ALL.filter((r) => r.name !== 'App Sessions Standard');
    const pick = pickReport(withoutStandard, 'sessions');
    expect(pick).toEqual({ error: 'report_not_found', candidates: ['App Sessions Detailed'] });
  });

  it('Detailed + Context only → error (Detailed is never picked)', () => {
    const list = [ref(26, 'App Sessions Detailed', 'APP_USAGE'), ref(64, 'App Sessions Context', 'FRAMEWORK_USAGE')];
    expect(pickReport(list, 'sessions')).toEqual({ error: 'report_not_found', candidates: ['App Sessions Detailed'] });
    expect(pickReport([ref(13, 'App Downloads Detailed', 'COMMERCE')], 'downloads')).toMatchObject({ error: 'report_not_found' });
  });

  it('0 candidates → report_not_found; >1 Standard → report_ambiguous with the names', () => {
    expect(pickReport([], 'downloads')).toEqual({ error: 'report_not_found', candidates: [] });
    const two = [ref(12, 'App Downloads Standard', 'COMMERCE'), ref(99, 'App Store Downloads Standard', 'COMMERCE')];
    expect(pickReport(two, 'downloads')).toEqual({
      error: 'report_ambiguous',
      candidates: ['App Downloads Standard', 'App Store Downloads Standard'],
    });
  });

  it('accepts the research spelling "App Store Downloads" and a single unsuffixed name; matching is case-insensitive', () => {
    expect(pickReport([ref(1, 'App Store Downloads Standard', 'COMMERCE')], 'downloads')).toEqual({ id: `r1-${REQ}` });
    expect(pickReport([ref(2, 'app downloads', 'commerce')], 'downloads')).toEqual({ id: `r2-${REQ}` });
    const twoPlain = [ref(2, 'App Downloads', 'COMMERCE'), ref(3, 'App Download', 'COMMERCE')];
    expect(pickReport(twoPlain, 'downloads')).toMatchObject({ error: 'report_ambiguous' });
  });

  it('other APP_USAGE / COMMERCE reports with similar words never match', () => {
    const others = [
      ref(21, 'App Store Installation and Deletion Standard', 'APP_USAGE'),
      ref(30, 'App Opt In', 'APP_USAGE'),
      ref(31, 'Platform App Installs', 'APP_USAGE'),
      ref(40, 'In-App Downloads Standard', 'COMMERCE'),
    ];
    expect(pickReport(others, 'downloads')).toMatchObject({ error: 'report_not_found' });
    expect(pickReport(others, 'sessions')).toMatchObject({ error: 'report_not_found' });
  });
});

describe('report outcome errors', () => {
  it('pick errors carry code and candidates; reason report_not_found', () => {
    const e = reportPickError('downloads', { error: 'report_ambiguous', candidates: ['A', 'B'] });
    expect(e).toMatchObject({ kind: 'not_found', store: 'apple', op: 'fetchStats', code: APPLE_REPORT_ERROR.ambiguous });
    expect(e.details.map((d) => d.detail)).toContain('A, B');
    expect(appleReportReason(e)).toBe('report_not_found');
    expect(appleReportReason(reportPickError('sessions', { error: 'report_not_found', candidates: [] }))).toBe('report_not_found');
  });

  it('format errors name the missing columns; reason format', () => {
    const e = reportFormatError('sessions', ['Unique Devices']);
    expect(e.message).toContain('Unique Devices');
    expect(appleReportReason(e)).toBe('format');
    expect(appleReportReason({ code: 'NOT_FOUND' })).toBeNull();
    expect(appleReportReason({})).toBeNull();
  });
});

describe('parseAppleDownloads', () => {
  const table = parseDelimited(statsFixtureText('apple', 'synth-app-downloads-standard.tsv'));

  it('sums first-time and redownloads per Date for the app only, types case-insensitive', () => {
    const r = parseAppleDownloads(table, APP);
    if ('error' in r) throw new Error('unexpected format error');
    expect(Object.fromEntries(r.byDate)).toEqual({
      '2026-10-09': { firstTime: 45, redownload: 9 },
      '2026-10-10': { firstTime: 37, redownload: 5 },
    });
    expect(r.unknownTypes).toEqual({ 'Family Sharing Download': 6 });
    expect(r.invalidRows).toBe(0);
  });

  it('another app id selects its own rows', () => {
    const r = parseAppleDownloads(table, '1500000099');
    if ('error' in r) throw new Error('unexpected format error');
    expect(Object.fromEntries(r.byDate)).toEqual({
      '2026-10-09': { firstTime: 500, redownload: 0 },
      '2026-10-10': { firstTime: 0, redownload: 70 },
    });
  });

  it('decodes every encoding the store may send to the same result', () => {
    for (const encoding of FIXTURE_ENCODINGS) {
      const bytes = statsFixtureBytes('apple', 'synth-app-downloads-standard.tsv', { encoding });
      const r = parseAppleDownloads(parseDelimited(decodeText(bytes).text), APP);
      expect('error' in r ? r : r.byDate.get('2026-10-09')).toEqual({ firstTime: 45, redownload: 9 });
    }
  });

  it('missing columns → format error naming them', () => {
    const t = parseDelimited('Date\tApp Apple Identifier\tType\tCount\n2026-10-09\t1500000001\tRedownload\t3\n');
    expect(parseAppleDownloads(t, APP)).toEqual({ error: 'format', missing: ['Download Type', 'Counts'] });
  });

  it('columns are found by name in any order and case; no app column → every row counts', () => {
    const t = parseDelimited('counts,DOWNLOAD TYPE,date\n3,First-time Download,2026-10-01\n4,Redownload,2026-10-01\n');
    const r = parseAppleDownloads(t, APP);
    expect('error' in r ? r : Object.fromEntries(r.byDate)).toEqual({ '2026-10-01': { firstTime: 3, redownload: 4 } });
  });

  it('sums every segment row of a date (device, territory, source type) for both counted types', () => {
    const t = parseDelimited(
      [
        'Date\tApp Apple Identifier\tDownload Type\tDevice\tTerritory\tSource Type\tCounts',
        `2026-10-09\t${APP}\tRedownload\tiPhone\tUS\tApp Store search\t4`,
        `2026-10-09\t${APP}\tRedownload\tiPad\tUS\tApp Store search\t3`,
        `2026-10-09\t${APP}\tRedownload\tiPhone\tDE\tApp referrer\t2`,
        `2026-10-09\t${APP}\tFirst-time Download\tiPhone\tUS\tApp Store browse\t10`,
        `2026-10-09\t${APP}\tFirst-time Download\tiPhone\tCZ\tWeb referrer\t5`,
        `2026-10-10\t${APP}\tRedownload\tiPhone\tUS\tApp Store search\t1`,
      ].join('\n'),
    );
    const r = parseAppleDownloads(t, APP);
    if ('error' in r) throw new Error('unexpected format error');
    expect(Object.fromEntries(r.byDate)).toEqual({
      '2026-10-09': { firstTime: 15, redownload: 9 },
      '2026-10-10': { firstTime: 0, redownload: 1 },
    });
  });

  it('invalid dates or counts are skipped and counted; updates and restores are not unknown', () => {
    const t = parseDelimited(
      [
        'Date\tDownload Type\tCounts',
        '10/09/2026\tFirst-time Download\t5',
        '2026-10-09\tFirst-time Download\t1,234',
        '2026-10-09T00:00:00Z\tFirst-time Download\t7',
        '2026-10-09\tAuto-update\t100',
        '2026-10-09\tManual update\t10',
        '2026-10-09\tRestore\t1',
      ].join('\n'),
    );
    const r = parseAppleDownloads(t, APP);
    if ('error' in r) throw new Error('unexpected format error');
    expect(Object.fromEntries(r.byDate)).toEqual({ '2026-10-09': { firstTime: 7, redownload: 0 } });
    expect(r.invalidRows).toBe(2);
    expect(r.unknownTypes).toEqual({});
  });
});

describe('parseAppleSessions', () => {
  const table = parseDelimited(statsFixtureText('apple', 'synth-app-sessions-standard.csv'));

  it('sums Unique Devices per Date for the app (quoted commas, CRLF, comma delimiter)', () => {
    expect(table.delimiter).toBe(',');
    const r = parseAppleSessions(table, APP);
    if ('error' in r) throw new Error('unexpected format error');
    expect(Object.fromEntries(r.byDate)).toEqual({ '2026-10-06': 135, '2026-10-07': 124 });
  });

  it('a header-only file (below the threshold) → no dates', () => {
    const r = parseAppleSessions(parseDelimited('Date,App Apple Identifier,Unique Devices\r\n'), APP);
    expect('error' in r ? r : r.byDate.size).toBe(0);
  });

  it('missing Unique Devices → format error', () => {
    expect(parseAppleSessions(parseDelimited('Date,Sessions\n2026-10-06,3\n'), APP)).toEqual({
      error: 'format',
      missing: ['Unique Devices'],
    });
  });
});

describe('rows and instance order', () => {
  const row = (metric: StatsDailyRow['metric'], date: string, value: number, processingDate: string): StatsDailyRow => ({
    metric,
    date,
    value,
    processingDate,
    source: 'apple_analytics',
  });

  it('downloadsRows emits both metrics per date; sessionsRows one', () => {
    const d = downloadsRows(new Map([['2026-10-09', { firstTime: 4, redownload: 1 }]]), '2026-10-11');
    expect(d).toEqual([
      row('apple_first_time_downloads', '2026-10-09', 4, '2026-10-11'),
      row('apple_redownloads', '2026-10-09', 1, '2026-10-11'),
    ]);
    expect(sessionsRows(new Map([['2026-10-06', 9]]), '2026-10-11')).toEqual([row('apple_active_devices', '2026-10-06', 9, '2026-10-11')]);
  });

  it('instances sort by processingDate, then id', () => {
    const list = [
      { id: 'b', processingDate: '2026-10-10' },
      { id: 'c', processingDate: '2026-10-09' },
      { id: 'a', processingDate: '2026-10-10' },
    ];
    expect([...list].sort(compareInstances).map((i) => i.id)).toEqual(['c', 'a', 'b']);
  });

  it('latestRows: the latest processingDate wins a Date; equal dates → the later instance; never summed', () => {
    const rows = [
      row('apple_first_time_downloads', '2026-10-09', 90, '2026-10-10'), // provisional
      row('apple_first_time_downloads', '2026-10-09', 100, '2026-10-11'), // final
      row('apple_first_time_downloads', '2026-10-10', 50, '2026-10-11'),
      row('apple_first_time_downloads', '2026-10-10', 55, '2026-10-11'), // republished, same processingDate
      row('apple_redownloads', '2026-10-09', 3, '2026-10-12'),
      row('apple_redownloads', '2026-10-09', 1, '2026-10-11'), // older, given later: ignored
    ];
    expect(latestRows(rows)).toEqual([
      row('apple_first_time_downloads', '2026-10-09', 100, '2026-10-11'),
      row('apple_first_time_downloads', '2026-10-10', 55, '2026-10-11'),
      row('apple_redownloads', '2026-10-09', 3, '2026-10-12'),
    ]);
  });
});
