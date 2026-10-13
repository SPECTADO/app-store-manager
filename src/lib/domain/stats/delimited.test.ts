import { describe, expect, it } from 'vitest';
import { columnIndex, missingColumns, parseDelimited, toInt } from './delimited';

describe('parseDelimited', () => {
  it('sniffs tab first, on the header line only', () => {
    const tsv = parseDelimited('Date\tApp Name\tCounts\n2026-10-01\tAcme, Inc.\t5\n');
    expect(tsv.delimiter).toBe('\t');
    expect(tsv.header).toEqual(['Date', 'App Name', 'Counts']);
    expect(tsv.rows).toEqual([['2026-10-01', 'Acme, Inc.', '5']]);

    const csv = parseDelimited('Date,Note\n2026-10-01,"a\tb"\n');
    expect(csv.delimiter).toBe(',');
    expect(csv.rows).toEqual([['2026-10-01', 'a\tb']]);
  });

  it('handles RFC 4180 quotes: escaped quotes, embedded delimiter and newline', () => {
    const t = parseDelimited('A,B,C\n"x, y","say ""hi""","line1\nline2"\n"",plain,\n');
    expect(t.rows).toEqual([
      ['x, y', 'say "hi"', 'line1\nline2'],
      ['', 'plain', ''],
    ]);
  });

  it('accepts CRLF, LF, a missing trailing newline and skips blank lines', () => {
    const crlf = parseDelimited('A,B\r\n1,2\r\n\r\n3,4\r\n');
    expect(crlf.rows).toEqual([
      ['1', '2'],
      ['3', '4'],
    ]);
    expect(parseDelimited('A,B\n1,2').rows).toEqual([['1', '2']]);
    expect(parseDelimited('A,B\n"q\r\nr",2\r\n').rows).toEqual([['q\r\nr', '2']]);
  });

  it('ignores a leading BOM and returns an empty table for empty text', () => {
    expect(parseDelimited('﻿Date,Counts\n1,2\n').header).toEqual(['Date', 'Counts']);
    expect(parseDelimited('')).toEqual({ header: [], rows: [], delimiter: ',' });
  });
});

describe('columnIndex / missingColumns', () => {
  const t = parseDelimited('Date\t App Apple Identifier \tDOWNLOAD TYPE\tCounts\n');
  it('matches case-insensitively and trimmed', () => {
    expect(columnIndex(t, 'app apple identifier')).toBe(1);
    expect(columnIndex(t, 'Download Type')).toBe(2);
    expect(columnIndex(t, ' counts ')).toBe(3);
    expect(columnIndex(t, 'Unique Devices')).toBe(-1);
  });
  it('lists missing columns', () => {
    expect(missingColumns(t, ['Date', 'Counts', 'Unique Devices', 'Sessions'])).toEqual(['Unique Devices', 'Sessions']);
  });
});

describe('toInt', () => {
  it('parses strict integers only', () => {
    expect(toInt('42')).toBe(42);
    expect(toInt(' 7 ')).toBe(7);
    expect(toInt('-3')).toBe(-3);
    expect(toInt('0')).toBe(0);
    expect(toInt('')).toBeNull();
    expect(toInt(undefined)).toBeNull();
    expect(toInt('1,234')).toBeNull();
    expect(toInt('1.5')).toBeNull();
    expect(toInt('1.000')).toBeNull();
    expect(toInt('12abc')).toBeNull();
    expect(toInt('99999999999999999999')).toBeNull();
  });
});
