import { decodeText } from '@/lib/domain/stats/decode';
import { parseDelimited } from '@/lib/domain/stats/delimited';
import { monthOf } from '@/lib/domain/stats/dates';
import { type PlayInstallsFile, parsePlayInstalls } from '@/lib/domain/stats/play-installs';
import type { StatsDailyRow } from '@/lib/domain/stats/types';
import { log } from '@/lib/log';
import { gunzipBytes } from '@/lib/stores/download';
import { StoreError } from '@/lib/stores/errors';
import type { GoogleStatsMethods } from '@/lib/stores/google/interface';
import type { GoogleCredentials, PlayStatsInput, PlayStatsMonth, PlayStatsResult } from '@/lib/stores/google/types';
import type { FetchLike } from '@/lib/stores/http';
import type { TokenProvider } from './client';
import { type GcsClient, type GcsObject, createGcsClient } from './gcs';

/**
 * LIVE Play usage stats (docs/design/stats.md §3): per month one objects.list with prefix
 * `stats/installs/installs_<pkg>_<yyyyMM>`, then `_overview.csv` if listed, else `_country.csv`; the object is
 * downloaded only when its name or generation differs from `known`. Bytes → gunzip (only when gzip magic) →
 * decodeText (UTF-16 BOM / NUL sniffing, UTF-8 fallback) → parseDelimited → parsePlayInstalls. Storage calls use the
 * separate read-only storage token of gcs.ts. Spread into createLiveGoogleStore.
 *
 * Errors: list/download StoreErrors pass through (403 permission, 404 not_found = bucket, a download 404 has code
 * GCS_OBJECT_NOT_FOUND); a file without the expected columns or with unusable cells → StoreError kind unknown,
 * code 'format' (details name the columns). Months run newest first, as given.
 */
export interface PlayStatsOptions {
  credentials: GoogleCredentials;
  fetch?: FetchLike;
  /** tests: replaces the read-only storage token fetch */
  storageTokenProvider?: TokenProvider;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** StoreError.code of an unparsable statistics file (maps to the stats reason 'format'). */
export const PLAY_STATS_FORMAT_CODE = 'format';

/** The object-name prefix of one month's installs files. */
export function playInstallsPrefix(pkg: string, month: string): string {
  return `stats/installs/installs_${pkg}_${month}`;
}

/** `_overview.csv` if listed, else `_country.csv`, else null (exact names: other dimensions are ignored). */
export function pickInstallsObject(objects: GcsObject[], prefix: string): { object: GcsObject; file: PlayInstallsFile } | null {
  const find = (suffix: string) => objects.find((o) => o.name === `${prefix}_${suffix}.csv`);
  const overview = find('overview');
  if (overview) return { object: overview, file: 'overview' };
  const country = find('country');
  return country ? { object: country, file: 'country' } : null;
}

function formatError(op: string, object: string, detail: string): StoreError {
  return new StoreError({
    kind: 'unknown',
    store: 'google',
    op,
    message: `The Play statistics file ${object} has an unexpected format`,
    code: PLAY_STATS_FORMAT_CODE,
    details: [{ code: PLAY_STATS_FORMAT_CODE, detail }],
  });
}

/** Parses one downloaded installs file into daily rows of `month` (rows dated outside the month are dropped). */
export async function playRowsFromBytes(
  op: string,
  bytes: Uint8Array,
  ctx: { pkg: string; month: string; object: string; file: PlayInstallsFile; generation: string },
): Promise<StatsDailyRow[]> {
  const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? await gunzipBytes(bytes, { op, store: 'google' }) : bytes;
  const { text, encoding } = decodeText(raw);
  const table = parseDelimited(text);
  const parsed = parsePlayInstalls(table, ctx.pkg, ctx.file);
  if ('error' in parsed) {
    log.warn('play stats file format', { op, file: ctx.file, encoding, missing: parsed.missing });
    throw formatError(op, ctx.object, `Missing or unusable columns: ${parsed.missing.join(', ')}`);
  }
  const source = ctx.file === 'overview' ? 'play_overview' : 'play_country';
  const rows: StatsDailyRow[] = [];
  let dropped = 0;
  for (const day of parsed.days) {
    if (monthOf(day.date) !== ctx.month) {
      dropped += 1;
      continue;
    }
    rows.push({ metric: 'play_user_installs', date: day.date, value: day.userInstalls, processingDate: ctx.generation, source });
    if (day.activeDevices !== null) {
      rows.push({ metric: 'play_active_devices', date: day.date, value: day.activeDevices, processingDate: ctx.generation, source });
    }
  }
  log.debug('play stats file', { op, file: ctx.file, encoding, days: parsed.days.length, dropped });
  return rows;
}

/** fetchStats over a GcsClient (shared by the LIVE methods and the fake-fetch tests). */
export async function fetchPlayStats(gcs: GcsClient, input: PlayStatsInput): Promise<PlayStatsResult> {
  const op = 'fetchStats';
  const months: PlayStatsMonth[] = [];
  for (const month of input.months) {
    const prefix = playInstallsPrefix(input.pkg, month);
    const picked = pickInstallsObject(await gcs.listObjects(op, input.bucket, prefix), prefix);
    if (!picked) {
      months.push({ month, object: null, file: null, generation: null, changed: false, rows: [] });
      continue;
    }
    const { object, file } = picked;
    const known = input.known?.[month];
    if (known && known.object === object.name && known.generation === object.generation) {
      months.push({ month, object: object.name, file, generation: object.generation, changed: false, rows: [] });
      continue;
    }
    const bytes = await gcs.download(op, input.bucket, object.name);
    const rows = await playRowsFromBytes(op, bytes, { pkg: input.pkg, month, object: object.name, file, generation: object.generation });
    months.push({ month, object: object.name, file, generation: object.generation, changed: true, rows });
  }
  return { months };
}

export function createPlayStatsMethods(options: PlayStatsOptions): GoogleStatsMethods {
  const gcs = createGcsClient({
    credentials: options.credentials,
    fetch: options.fetch,
    tokenProvider: options.storageTokenProvider,
    sleep: options.sleep,
    random: options.random,
  });
  return {
    fetchStats: (input) => fetchPlayStats(gcs, input),
  };
}
