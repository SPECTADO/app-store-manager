import { describe, expect, it } from 'vitest';
import { statsFixtureText } from '@/test/stats-fixtures';
import { parseDelimited } from './delimited';
import { parsePlayInstalls } from './play-installs';

const PKG = 'com.acme.tickets';
const table = (text: string) => parseDelimited(text);
const HEADER = 'Date,Package Name,Daily User Installs,Installs on active devices';

describe('parsePlayInstalls', () => {
  it('overview: one entry per date with installs and active devices', () => {
    const r = parsePlayInstalls(table(statsFixtureText('google', 'synth-installs_com.acme.tickets_202609_overview.csv')), PKG, 'overview');
    if ('error' in r) throw new Error('unexpected format error');
    expect(r.days).toHaveLength(30);
    expect(r.days[0]).toEqual({ date: '2026-09-01', userInstalls: 67, activeDevices: 15013 });
    expect(r.days[29]).toEqual({ date: '2026-09-30', userInstalls: 65, activeDevices: 15390 });
    expect(r.days.map((d) => d.date)).toEqual([...r.days.map((d) => d.date)].sort());
  });

  it('country: Daily User Installs summed per date, active devices always null (never summed)', () => {
    const r = parsePlayInstalls(table(statsFixtureText('google', 'synth-installs_com.acme.tickets_202609_country.csv')), PKG, 'country');
    if ('error' in r) throw new Error('unexpected format error');
    expect(r.days).toHaveLength(30);
    expect(r.days[0]).toEqual({ date: '2026-09-01', userInstalls: 40 + 20 + 7, activeDevices: null });
    expect(r.days[1]).toEqual({ date: '2026-09-02', userInstalls: 44 + 22 + 7, activeDevices: null });
    expect(r.days.every((d) => d.activeDevices === null)).toBe(true);
  });

  it('country: a repeated date + country replaces the earlier row instead of double counting', () => {
    const text = 'Date,Country,Daily User Installs,Installs on active devices\n2026-09-01,US,5,9\n2026-09-01,us,7,9\n2026-09-01,DE,1,3\n';
    const r = parsePlayInstalls(table(text), PKG, 'country');
    expect(r).toEqual({ days: [{ date: '2026-09-01', userInstalls: 8, activeDevices: null }] });
  });

  it('filters by Package Name (case-insensitive) when the column exists; works without it', () => {
    const text = `${HEADER}\n2026-09-01,COM.ACME.TICKETS,3,10\n2026-09-01,com.other.app,99,99\n`;
    expect(parsePlayInstalls(table(text), PKG, 'overview')).toEqual({ days: [{ date: '2026-09-01', userInstalls: 3, activeDevices: 10 }] });
    const noPkg = 'Date,Daily User Installs,Installs on active devices\n2026-09-02,4,11\n';
    expect(parsePlayInstalls(table(noPkg), PKG, 'overview')).toEqual({ days: [{ date: '2026-09-02', userInstalls: 4, activeDevices: 11 }] });
  });

  it('finds columns by name in any order and case, TSV included', () => {
    const text = 'installs on active devices\tDAILY USER INSTALLS\tdate\n12\t3\t2026-09-05\n';
    expect(parsePlayInstalls(table(text), PKG, 'overview')).toEqual({ days: [{ date: '2026-09-05', userInstalls: 3, activeDevices: 12 }] });
  });

  it('missing columns → format with the missing names', () => {
    expect(parsePlayInstalls(table('Date,Daily Device Installs\n2026-09-01,4\n'), PKG, 'overview')).toEqual({
      error: 'format',
      missing: ['Daily User Installs', 'Installs on active devices'],
    });
    // the country file must still carry the active-devices column (same export shape), even though it is not read
    expect(parsePlayInstalls(table('Date,Country,Daily User Installs\n2026-09-01,US,4\n'), PKG, 'country')).toEqual({
      error: 'format',
      missing: ['Installs on active devices'],
    });
  });

  it('country file without a Country column → format (never keeps only the last row of a date)', () => {
    const text = 'Date,Package Name,Country Code,Daily User Installs,Installs on active devices\n' +
      `2026-09-01,${PKG},US,40,1\n2026-09-01,${PKG},DE,20,1\n2026-09-01,${PKG},CZ,7,1\n`;
    expect(parsePlayInstalls(table(text), PKG, 'country')).toEqual({ error: 'format', missing: ['Country'] });
    // the overview file has no Country column and does not need one
    expect(parsePlayInstalls(table(`${HEADER}\n2026-09-01,${PKG},3,10\n`), PKG, 'overview')).toEqual({
      days: [{ date: '2026-09-01', userInstalls: 3, activeDevices: 10 }],
    });
  });

  it('an unusable date or a non-integer cell → format (fail closed)', () => {
    expect(parsePlayInstalls(table(`${HEADER}\n09/01/2026,${PKG},3,10\n`), PKG, 'overview')).toEqual({ error: 'format', missing: ['Date'] });
    expect(parsePlayInstalls(table(`${HEADER}\n2026-09-01,${PKG},"1,234",10\n`), PKG, 'overview')).toEqual({
      error: 'format',
      missing: ['Daily User Installs'],
    });
    expect(parsePlayInstalls(table(`${HEADER}\n2026-09-01,${PKG},3,-1\n`), PKG, 'overview')).toEqual({
      error: 'format',
      missing: ['Installs on active devices'],
    });
  });

  it('country file without a Country column → format (never keeps only the last row of a date)', () => {
    const text = 'Date,Package Name,Country Code,Daily User Installs,Installs on active devices\n' +
      `2026-09-01,${PKG},US,40,1\n2026-09-01,${PKG},DE,20,1\n2026-09-01,${PKG},CZ,7,1\n`;
    expect(parsePlayInstalls(table(text), PKG, 'country')).toEqual({ error: 'format', missing: ['Country'] });
    // the overview file has no Country column and does not need one
    expect(parsePlayInstalls(table(`${HEADER}\n2026-09-01,${PKG},3,10\n`), PKG, 'overview')).toEqual({
      days: [{ date: '2026-09-01', userInstalls: 3, activeDevices: 10 }],
    });
  });

  it('empty cells: a date without installs is missing (not 0); an empty active cell is null; blank lines skipped', () => {
    const text = `${HEADER}\n2026-09-01,${PKG},,10\n\n2026-09-02,${PKG},5,\n`;
    expect(parsePlayInstalls(table(text), PKG, 'overview')).toEqual({ days: [{ date: '2026-09-02', userInstalls: 5, activeDevices: null }] });
  });

  it('header only → no days', () => {
    expect(parsePlayInstalls(table(`${HEADER}\n`), PKG, 'overview')).toEqual({ days: [] });
  });
});
