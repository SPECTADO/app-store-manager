import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

/**
 * Usage-stats fixtures (docs/design/stats.md §4) under src/lib/stores/__fixtures__/{apple,google}/stats/. Text
 * fixtures are stored UTF-8; tests re-encode them here (UTF-16LE with or without BOM, UTF-16BE with BOM, UTF-8
 * with BOM) and gzip them, so one file covers every encoding the stores may send.
 */

export type StatsFixtureStore = 'apple' | 'google';

export const STATS_FIXTURE_DIRS: Record<StatsFixtureStore, string> = {
  apple: path.resolve(__dirname, '../lib/stores/__fixtures__/apple/stats'),
  google: path.resolve(__dirname, '../lib/stores/__fixtures__/google/stats'),
};

export const PROVENANCE_FILE = 'PROVENANCE.json';

export interface ProvenanceEntry {
  kind: 'synthesized' | 'observed';
  /** where the shape / values come from */
  source: string;
  /** 'YYYY-MM-DD' recorded */
  date: string;
}

export function statsFixturePath(store: StatsFixtureStore, name: string): string {
  return path.join(STATS_FIXTURE_DIRS[store], name);
}

export function statsFixtureText(store: StatsFixtureStore, name: string): string {
  return readFileSync(statsFixturePath(store, name), 'utf8');
}

export function statsFixtureJson<T = unknown>(store: StatsFixtureStore, name: string): T {
  return JSON.parse(statsFixtureText(store, name)) as T;
}

/** Every fixture file of the store (PROVENANCE.json excluded), sorted. */
export function listStatsFixtures(store: StatsFixtureStore): string[] {
  return readdirSync(STATS_FIXTURE_DIRS[store])
    .filter((f) => f !== PROVENANCE_FILE)
    .sort((a, b) => a.localeCompare(b));
}

export function readProvenance(store: StatsFixtureStore): Record<string, ProvenanceEntry> {
  return statsFixtureJson<Record<string, ProvenanceEntry>>(store, PROVENANCE_FILE);
}

export type FixtureEncoding = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16le-bom' | 'utf-16be-bom';

export const FIXTURE_ENCODINGS: readonly FixtureEncoding[] = ['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16le-bom', 'utf-16be-bom'];

/** Encodes text as the stores might send it (UTF-16BE is only ever sent with a BOM). */
export function encodeText(text: string, encoding: FixtureEncoding): Uint8Array {
  let out: Buffer;
  switch (encoding) {
    case 'utf-8':
      out = Buffer.from(text, 'utf8');
      break;
    case 'utf-8-bom':
      out = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);
      break;
    case 'utf-16le':
      out = Buffer.from(text, 'utf16le');
      break;
    case 'utf-16le-bom':
      out = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
      break;
    case 'utf-16be-bom': {
      const le = Buffer.from(text, 'utf16le');
      const be = Buffer.alloc(le.length);
      for (let i = 0; i + 1 < le.length; i += 2) {
        be[i] = le[i + 1] ?? 0;
        be[i + 1] = le[i] ?? 0;
      }
      out = Buffer.concat([Buffer.from([0xfe, 0xff]), be]);
      break;
    }
  }
  return new Uint8Array(out);
}

export function gzipBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(gzipSync(bytes));
}

/** A text fixture as bytes on the wire: re-encoded and optionally gzipped. */
export function statsFixtureBytes(
  store: StatsFixtureStore,
  name: string,
  opts: { encoding?: FixtureEncoding; gzip?: boolean } = {},
): Uint8Array {
  const encoded = encodeText(statsFixtureText(store, name), opts.encoding ?? 'utf-8');
  return opts.gzip ? gzipBytes(encoded) : encoded;
}

export function md5Hex(bytes: Uint8Array): string {
  return createHash('md5').update(bytes).digest('hex'); // NOSONAR S4790 — test fixture mirroring Apple's MD5 segment checksum, not security
}

/**
 * A GET /v1/analyticsReportInstances/{id}/segments document whose `sizeInBytes` and `checksum` (MD5 hex) match
 * the given segment bodies.
 */
export function segmentsDocument(instanceId: string, segments: { url: string; bytes: Uint8Array; id?: string }[]) {
  return {
    data: segments.map((s, i) => ({
      type: 'analyticsReportSegments',
      id: s.id ?? `seg-${instanceId}-${i}`,
      attributes: { checksum: md5Hex(s.bytes), sizeInBytes: s.bytes.byteLength, url: s.url },
    })),
    links: { self: `https://api.appstoreconnect.apple.com/v1/analyticsReportInstances/${instanceId}/segments` },
    meta: { paging: { total: segments.length, limit: 50 } },
  };
}
