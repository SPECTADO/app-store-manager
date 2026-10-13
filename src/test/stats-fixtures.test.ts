import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeText } from '@/lib/domain/stats/decode';
import { columnIndex, parseDelimited } from '@/lib/domain/stats/delimited';
import { MOCK_ANALYTICS_REPORTS } from '@/lib/stores/mock/fixture';
import {
  FIXTURE_ENCODINGS,
  type StatsFixtureStore,
  listStatsFixtures,
  md5Hex,
  readProvenance,
  segmentsDocument,
  statsFixtureBytes,
  statsFixtureJson,
  statsFixtureText,
} from './stats-fixtures';

const STORES: StatsFixtureStore[] = ['apple', 'google'];

describe('stats fixtures provenance (stats.md §4)', () => {
  it.each(STORES)('%s: PROVENANCE.json lists exactly the fixture files', (store) => {
    expect(Object.keys(readProvenance(store)).sort()).toEqual(listStatsFixtures(store));
  });

  it.each(STORES)('%s: entries are well-formed; synthesized ⇔ synth- prefix; live-* is observed', (store) => {
    for (const [file, entry] of Object.entries(readProvenance(store))) {
      expect(['synthesized', 'observed']).toContain(entry.kind);
      expect(entry.source.length).toBeGreaterThan(10);
      expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(file.startsWith('synth-')).toBe(entry.kind === 'synthesized');
      if (file.startsWith('live-')) expect(entry.kind).toBe('observed');
    }
  });

  it('has the files the design names', () => {
    expect(listStatsFixtures('apple')).toEqual([
      'error-stats-forbidden.json',
      'reports-page.json',
      'synth-app-downloads-standard.tsv',
      'synth-app-sessions-standard.csv',
      'synth-instances.json',
      'synth-report-requests-empty.json',
      'synth-report-requests.json',
      'synth-segments.json',
    ]);
    expect(listStatsFixtures('google')).toEqual([
      'synth-gcs-error-403.json',
      'synth-gcs-error-404.json',
      'synth-installs_com.acme.tickets_202609_country.csv',
      'synth-installs_com.acme.tickets_202609_overview.csv',
      'synth-objects-list-country-only.json',
      'synth-objects-list-empty.json',
      'synth-objects-list.json',
    ]);
  });
});

interface ReportsPage {
  data: { id: string; attributes: { name: string; category: string } }[];
}

describe('observed Apple fixtures', () => {
  it('reports-page.json: one page of ~190 reports with the observed names, no "App Store Downloads"', () => {
    const page = statsFixtureJson<ReportsPage>('apple', 'reports-page.json');
    expect(page.data).toHaveLength(190);
    const named = page.data.map((r) => `${r.attributes.category}/${r.attributes.name}`);
    for (const n of [
      'COMMERCE/App Downloads Standard',
      'COMMERCE/App Downloads Detailed',
      'APP_USAGE/App Sessions Standard',
      'APP_USAGE/App Sessions Detailed',
      'FRAMEWORK_USAGE/App Sessions Context',
    ]) {
      expect(named).toContain(n);
    }
    expect(page.data.some((r) => /app store downloads/i.test(r.attributes.name))).toBe(false);
    const requestId = page.data[0]?.id.replace(/^r\d+-/, '');
    for (const r of page.data) expect(r.id).toMatch(new RegExp(`^r\\d+-${requestId}$`));
    expect(new Set(page.data.map((r) => r.id)).size).toBe(190);
  });

  it('every mock analytics report is on the observed page with the same category', () => {
    const page = statsFixtureJson<ReportsPage>('apple', 'reports-page.json');
    for (const m of MOCK_ANALYTICS_REPORTS) {
      const hit = page.data.find((r) => r.attributes.name === m.name);
      expect(hit?.attributes.category).toBe(m.category);
      expect(hit?.id.startsWith(`r${m.n}-`)).toBe(true);
    }
  });

  it('error-stats-forbidden.json is the observed 403 body', () => {
    expect(statsFixtureJson('apple', 'error-stats-forbidden.json')).toMatchObject({
      errors: [{ status: '403', code: 'FORBIDDEN_ERROR', detail: 'The API key in use does not allow this request' }],
    });
  });

  it('synth-instances.json has two instances sharing a processingDate', () => {
    const doc = statsFixtureJson<{ data: { attributes: { processingDate: string; granularity: string } }[] }>('apple', 'synth-instances.json');
    const dates = doc.data.map((d) => d.attributes.processingDate);
    expect(new Set(dates).size).toBeLessThan(dates.length);
    for (const d of doc.data) expect(d.attributes.granularity).toBe('DAILY');
  });
});

describe('text fixtures survive every wire encoding (decode + parse)', () => {
  const cases: [StatsFixtureStore, string, '\t' | ',', string][] = [
    ['apple', 'synth-app-downloads-standard.tsv', '\t', 'Download Type'],
    ['apple', 'synth-app-sessions-standard.csv', ',', 'Unique Devices'],
    ['google', 'synth-installs_com.acme.tickets_202609_overview.csv', ',', 'Daily User Installs'],
    ['google', 'synth-installs_com.acme.tickets_202609_country.csv', ',', 'Installs on active devices'],
  ];
  it.each(cases)('%s %s', (store, name, delimiter, column) => {
    const expected = parseDelimited(statsFixtureText(store, name));
    expect(columnIndex(expected, column)).toBeGreaterThanOrEqual(0);
    for (const encoding of FIXTURE_ENCODINGS) {
      const gz = statsFixtureBytes(store, name, { encoding, gzip: true });
      const { text } = decodeText(new Uint8Array(gunzipSync(gz)));
      const table = parseDelimited(text);
      expect(table.delimiter).toBe(delimiter);
      expect(table).toEqual(expected);
    }
  });

  it('segmentsDocument carries the real size and MD5 of each body', () => {
    const bytes = statsFixtureBytes('apple', 'synth-app-downloads-standard.tsv', { gzip: true });
    const doc = segmentsDocument('inst-1', [{ url: 'https://s3.example/x', bytes }]);
    expect(doc.data[0]?.attributes).toEqual({ checksum: md5Hex(bytes), sizeInBytes: bytes.byteLength, url: 'https://s3.example/x' });
    expect(doc.data[0]?.attributes.checksum).toMatch(/^[0-9a-f]{32}$/);
  });
});
