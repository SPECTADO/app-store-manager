import { describe, expect, it } from 'vitest';
import { addDays, diffDays, isIsoDate, monthOf, parseDate, playMonths, ptDate, utcDate } from './dates';

const at = (iso: string) => Date.parse(iso);

describe('utcDate / ptDate', () => {
  it('formats the UTC calendar date', () => {
    expect(utcDate(at('2026-10-13T00:00:00Z'))).toBe('2026-10-13');
    expect(utcDate(at('2026-10-13T23:59:59.999Z'))).toBe('2026-10-13');
    expect(utcDate(at('2026-12-31T23:59:59Z'))).toBe('2026-12-31');
  });

  it('formats Pacific Time across DST (PDT = UTC−7, PST = UTC−8)', () => {
    // summer: 06:59 UTC is 23:59 PDT the previous day; 07:00 UTC is midnight PDT
    expect(ptDate(at('2026-07-01T06:59:00Z'))).toBe('2026-06-30');
    expect(ptDate(at('2026-07-01T07:00:00Z'))).toBe('2026-07-01');
    // winter: 07:59 UTC is still the previous day (PST)
    expect(ptDate(at('2026-01-15T07:59:00Z'))).toBe('2026-01-14');
    expect(ptDate(at('2026-01-15T08:00:00Z'))).toBe('2026-01-15');
    // DST ends 2026-11-01 09:00 UTC (02:00 PDT → 01:00 PST)
    expect(ptDate(at('2026-11-01T08:30:00Z'))).toBe('2026-11-01');
    expect(ptDate(at('2026-11-02T07:30:00Z'))).toBe('2026-11-01');
    expect(ptDate(at('2026-11-02T08:00:00Z'))).toBe('2026-11-02');
    // DST starts 2026-03-08 10:00 UTC
    expect(ptDate(at('2026-03-08T07:59:00Z'))).toBe('2026-03-07');
    expect(ptDate(at('2026-03-09T06:59:00Z'))).toBe('2026-03-08');
    expect(ptDate(at('2026-03-09T07:00:00Z'))).toBe('2026-03-09');
    // new year in UTC is still the old year in PT
    expect(ptDate(at('2027-01-01T05:00:00Z'))).toBe('2026-12-31');
  });
});

describe('addDays / diffDays / parseDate', () => {
  it('crosses month, year and leap-day edges', () => {
    expect(addDays('2026-10-01', -1)).toBe('2026-09-30');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01');
    expect(addDays('2026-10-13', -29)).toBe('2026-09-14');
    expect(addDays('2026-03-08', 1)).toBe('2026-03-09'); // no DST effect: pure calendar math
    expect(addDays('2026-10-13', 0)).toBe('2026-10-13');
  });

  it('diffDays is the inverse of addDays', () => {
    expect(diffDays('2026-09-14', '2026-10-13')).toBe(29);
    expect(diffDays('2026-10-13', '2026-09-14')).toBe(-29);
    expect(diffDays('2026-12-31', '2027-01-01')).toBe(1);
  });

  it('rejects malformed or impossible dates', () => {
    expect(() => parseDate('2026-1-01')).toThrow(/Invalid date/);
    expect(() => parseDate('2026-02-30')).toThrow(/Invalid date/);
    expect(() => addDays('13/10/2026', 1)).toThrow();
    expect(isIsoDate('2026-10-13')).toBe(true);
    expect(isIsoDate('2026-13-01')).toBe(false);
    expect(isIsoDate('')).toBe(false);
  });

  it('monthOf gives yyyyMM', () => {
    expect(monthOf('2026-09-30')).toBe('202609');
    expect(() => monthOf('2026-09')).toThrow();
  });
});

describe('playMonths', () => {
  it('covers [today − 40, today], newest first', () => {
    expect(playMonths('2026-10-13')).toEqual(['202610', '202609']); // 40 days back = 2026-09-03
    expect(playMonths('2026-10-09')).toEqual(['202610', '202609', '202608']); // back to 2026-08-30
    expect(playMonths('2026-10-31')).toEqual(['202610', '202609']); // back to 2026-09-21
  });

  it('crosses the year edge', () => {
    expect(playMonths('2027-01-05')).toEqual(['202701', '202612', '202611']); // back to 2026-11-26
    expect(playMonths('2027-01-31')).toEqual(['202701', '202612']); // back to 2026-12-22
  });

  it('handles March after a short February', () => {
    expect(playMonths('2027-03-10')).toEqual(['202703', '202702', '202701']); // back to 2027-01-29
  });
});
