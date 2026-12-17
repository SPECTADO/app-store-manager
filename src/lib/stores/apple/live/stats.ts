import { createHash } from 'node:crypto';
import {
  type AppleReportRef,
  type PickReportResult,
  APPLE_REPORT_CATEGORY,
  APPLE_REPORT_ERROR,
  compareInstances,
  downloadsRows,
  latestRows,
  parseAppleDownloads,
  parseAppleSessions,
  pickReport,
  reportFormatError,
  reportPickError,
  sessionsRows,
} from '@/lib/domain/stats/apple-reports';
import { decodeText } from '@/lib/domain/stats/decode';
import { parseDelimited } from '@/lib/domain/stats/delimited';
import type { AppleReportKind, StatsDailyRow } from '@/lib/domain/stats/types';
import { log } from '@/lib/log';
import type { AppleStatsMethods } from '@/lib/stores/apple/interface';
import type { AppleReportOutcome, AppleStatsInput, AppleStatsRequest, AppleStatsResult } from '@/lib/stores/apple/types';
import { APPLE_SEGMENT_MAX_BYTES, fetchBytes, gunzipBytes } from '@/lib/stores/download';
import { StoreError, type StoreErrorJson, isStoreError } from '@/lib/stores/errors';
import type { FetchLike } from '@/lib/stores/http';
import { type AppleClient, type GetOptions, type JsonApiDocument, type Resource, qs, seg } from './client';
import { unexpectedResponse } from './errors';

/**
 * LIVE Apple usage stats (docs/design/stats.md §3): analytics report requests, reports, DAILY instances, segments
 * (fetched through stores/download.ts without an Authorization header), gunzip, decode, parse. Spread into
 * createLiveAppleStore. Pure I/O: no DB, no audit; throws only StoreError.
 *
 * Error policy of fetchStats: a StoreError from an App Store Connect call (auth, permission, rate_limited, …)
 * fails the whole call; a 429 is never retried (the job defers the account). Per report, a missing / ambiguous
 * report, a file without the needed columns, or an instance whose rows give no usable value for the app (none
 * of the app's rows has a valid Date and integer count, or no row is the app's) becomes that report's `{ error }`
 * outcome with code REPORT_FORMAT: such an instance is never in `processed`, so a parser fixed later still reads
 * it while Apple keeps it (fail closed on values as well as columns). Per instance, a segment
 * that cannot be used (size or checksum mismatch, corrupt gzip, an expired URL twice, too large) skips the
 * instance: it is not in `processed` and is tried again on the next run. Transient download failures (after the
 * retries in fetchBytes) and 429 / 401 fail the whole call.
 */
export interface AppleStatsOptions {
  /** transport for segment downloads (pre-signed URLs); default global fetch */
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** Instances fetched per report by default, newest first (Apple keeps instances 35 days). */
export const DEFAULT_MAX_INSTANCES = 40;

/** Every stats GET: a 429 is thrown at once (only transient errors are retried). */
const NO_429_RETRY: GetOptions = { retryRateLimit: false };

const ONGOING_QUERY = 'filter[accessType]=ONGOING';
const INSTANCES_QUERY = 'filter[granularity]=DAILY&limit=200';
const REPORTS_LIMIT_QUERY = 'limit=200';

const str = (r: Resource, key: string): string | null => {
  const v = r.attributes?.[key];
  return typeof v === 'string' ? v : null;
};

function toRequest(r: Resource): AppleStatsRequest {
  return { id: r.id, stoppedDueToInactivity: r.attributes?.stoppedDueToInactivity === true };
}

/** A request that is no ONGOING one (other access type) is ignored; a missing accessType is trusted (filtered). */
function ongoing(r: Resource): boolean {
  const accessType = str(r, 'accessType');
  return accessType === null || accessType === 'ONGOING';
}

/** Non-stopped first, then the API order. */
function preferActive(list: AppleStatsRequest[]): AppleStatsRequest | null {
  return list.find((r) => !r.stoppedDueToInactivity) ?? list[0] ?? null;
}

interface Instance {
  id: string;
  processingDate: string;
}

interface Segment {
  url: string;
  sizeInBytes: number | null;
  checksum: string | null;
}

/** Thrown inside fetchStats for one instance; caught there and turned into "skip this instance". */
class InstanceSkipped extends Error {}

/**
 * A report file without the needed columns (`missing`), or an instance with rows but no usable value for the app
 * (`detail`); caught and turned into the report's `{ error }` outcome (code REPORT_FORMAT).
 */
class FormatError extends Error {
  readonly missing: string[];
  readonly detail: string | null;
  constructor(problem: { missing: string[] } | { detail: string }) {
    const missing = 'missing' in problem ? problem.missing : [];
    const detail = 'detail' in problem ? problem.detail : null;
    super(detail ?? `missing columns: ${missing.join(', ')}`);
    this.missing = missing;
    this.detail = detail;
  }
}

const REPORT_LABEL: Record<AppleReportKind, string> = { downloads: 'App Downloads', sessions: 'App Sessions' };

/** The `{ error }` of a FormatError: missing columns via reportFormatError, unreadable values with the same code. */
function formatErrorJson(kind: AppleReportKind, e: FormatError): StoreErrorJson {
  if (e.detail === null) return reportFormatError(kind, e.missing);
  const code = APPLE_REPORT_ERROR.format;
  const message = `The ${REPORT_LABEL[kind]} report has an unexpected format (${e.detail})`;
  return { kind: 'unknown', store: 'apple', op: 'fetchStats', message, code, details: [{ code, detail: message }] };
}

const isGzip = (b: Uint8Array) => b.byteLength >= 2 && b[0] === 0x1f && b[1] === 0x8b;
const md5 = (b: Uint8Array) => createHash('md5').update(b).digest('hex'); // NOSONAR S4790 — integrity check against the MD5 checksum Apple publishes per segment, not security

/** Kinds that fail the whole fetchStats when a segment download fails; anything else skips the instance. */
const FATAL_DOWNLOAD_KINDS: readonly string[] = ['auth', 'rate_limited', 'transient'];

export function createAppleStatsMethods(client: AppleClient, options: AppleStatsOptions = {}): AppleStatsMethods {
  const OP_FIND = 'findStatsRequest';
  const OP_SETUP = 'ensureStatsSetup';
  const OP_FETCH = 'fetchStats';

  async function listRequests(op: string, appId: string): Promise<AppleStatsRequest[]> {
    const doc = await client.getAll(op, `/v1/apps/${seg(appId)}/analyticsReportRequests`, ONGOING_QUERY, NO_429_RETRY);
    return doc.data.filter(ongoing).map(toRequest);
  }

  async function findStatsRequest(appId: string): Promise<AppleStatsRequest | null> {
    return preferActive(await listRequests(OP_FIND, appId));
  }

  // ── report resolution ──────────────────────────────────────────────────────────────────────────────────────

  const reportRefs = (doc: JsonApiDocument): AppleReportRef[] =>
    doc.data.map((r) => ({ id: r.id, name: str(r, 'name') ?? '', category: str(r, 'category') ?? '' }));

  /**
   * Resolves the missing report ids: per kind `filter[category]=…`; a kind not found there falls back to one
   * unfiltered listing (shared by both kinds). A rejected filter (400) also falls back.
   */
  async function resolveReports(
    requestId: string,
    kinds: AppleReportKind[],
  ): Promise<Partial<Record<AppleReportKind, PickReportResult>>> {
    const path = `/v1/analyticsReportRequests/${seg(requestId)}/reports`;
    const out: Partial<Record<AppleReportKind, PickReportResult>> = {};
    const retry: AppleReportKind[] = [];
    for (const kind of kinds) {
      let pick: PickReportResult;
      try {
        const doc = await client.getAll(OP_FETCH, path, qs`filter[category]=${APPLE_REPORT_CATEGORY[kind]}&limit=200`, NO_429_RETRY);
        pick = pickReport(reportRefs(doc), kind);
      } catch (e) {
        if (!isStoreError(e) || e.kind !== 'validation') throw e;
        pick = { error: 'report_not_found', candidates: [] };
      }
      out[kind] = pick;
      if ('error' in pick && pick.error === 'report_not_found') retry.push(kind);
    }
    if (retry.length) {
      const all = reportRefs(await client.getAll(OP_FETCH, path, REPORTS_LIMIT_QUERY, NO_429_RETRY));
      for (const kind of retry) out[kind] = pickReport(all, kind);
    }
    for (const kind of kinds) {
      const pick = out[kind];
      if (pick && 'error' in pick) log.warn('apple stats report not picked', { kind, error: pick.error, candidates: pick.candidates });
    }
    return out;
  }

  // ── instances and segments ─────────────────────────────────────────────────────────────────────────────────

  async function listInstances(reportId: string): Promise<Instance[]> {
    const doc = await client.getAll(OP_FETCH, `/v1/analyticsReports/${seg(reportId)}/instances`, INSTANCES_QUERY, NO_429_RETRY);
    const out: Instance[] = [];
    for (const r of doc.data) {
      const processingDate = str(r, 'processingDate');
      const granularity = str(r, 'granularity');
      if (granularity !== null && granularity !== 'DAILY') continue;
      if (!processingDate || !/^\d{4}-\d{2}-\d{2}/.test(processingDate)) throw unexpectedResponse(OP_FETCH, 'instance without processingDate');
      out.push({ id: r.id, processingDate: processingDate.slice(0, 10) });
    }
    return out;
  }

  async function listSegments(instanceId: string): Promise<Segment[]> {
    const doc = await client.getAll(OP_FETCH, `/v1/analyticsReportInstances/${seg(instanceId)}/segments`, undefined, NO_429_RETRY);
    return doc.data.map((r) => {
      const url = str(r, 'url');
      if (!url) throw unexpectedResponse(OP_FETCH, 'segment without url');
      const size = r.attributes?.sizeInBytes;
      return { url, sizeInBytes: typeof size === 'number' ? size : null, checksum: str(r, 'checksum') };
    });
  }

  /** Downloads one segment immediately (5-minute URL), no Authorization header; verifies size and MD5. */
  async function downloadSegment(s: Segment): Promise<Uint8Array> {
    const bytes = await fetchBytes(s.url, {
      op: OP_FETCH,
      store: 'apple',
      maxBytes: APPLE_SEGMENT_MAX_BYTES,
      fetch: options.fetch,
      sleep: options.sleep,
      random: options.random,
      now: options.now,
    });
    if (s.sizeInBytes !== null && bytes.byteLength !== s.sizeInBytes) {
      throw new InstanceSkipped(`size ${bytes.byteLength} ≠ sizeInBytes ${s.sizeInBytes}`);
    }
    // checksum: MD5 when it looks like one (UNCONFIRMED in Apple's docs); any other form is not checked
    if (s.checksum && /^[0-9a-f]{32}$/i.test(s.checksum) && md5(bytes) !== s.checksum.toLowerCase()) {
      throw new InstanceSkipped('checksum mismatch');
    }
    return bytes;
  }

  /** Lists and downloads every segment; a 403 from the segment host (URL expired) re-lists once. */
  async function downloadInstance(instanceId: string): Promise<Uint8Array[]> {
    for (let attempt = 0; ; attempt++) {
      const segments = await listSegments(instanceId);
      try {
        const out: Uint8Array[] = [];
        for (const s of segments) out.push(await downloadSegment(s));
        return out;
      } catch (e) {
        if (!isStoreError(e)) throw e;
        if (e.kind === 'permission' && attempt === 0) continue;
        if (FATAL_DOWNLOAD_KINDS.includes(e.kind)) throw e;
        throw new InstanceSkipped(e.message);
      }
    }
  }

  /** gunzip (when gzipped) → decode → parse → rows of one instance, segments summed per Date. */
  async function parseInstance(
    kind: AppleReportKind,
    appId: string,
    instance: Instance,
    bodies: Uint8Array[],
  ): Promise<StatsDailyRow[]> {
    const downloads = new Map<string, { firstTime: number; redownload: number }>();
    const sessions = new Map<string, number>();
    const unknownTypes: Record<string, number> = {};
    let invalidRows = 0;
    let fileRows = 0;
    for (const body of bodies) {
      let raw: Uint8Array;
      try {
        raw = isGzip(body) ? await gunzipBytes(body, { op: OP_FETCH, store: 'apple' }) : body;
      } catch (e) {
        throw new InstanceSkipped(e instanceof Error ? e.message : 'gunzip failed');
      }
      const table = parseDelimited(decodeText(raw).text);
      if (table.header.length === 0 && table.rows.length === 0) continue; // empty segment
      fileRows += table.rows.length;
      if (kind === 'downloads') {
        const parsed = parseAppleDownloads(table, appId);
        if ('error' in parsed) throw new FormatError({ missing: parsed.missing });
        for (const [date, v] of parsed.byDate) {
          const acc = downloads.get(date) ?? { firstTime: 0, redownload: 0 };
          acc.firstTime += v.firstTime;
          acc.redownload += v.redownload;
          downloads.set(date, acc);
        }
        for (const [type, n] of Object.entries(parsed.unknownTypes)) unknownTypes[type] = (unknownTypes[type] ?? 0) + n;
        invalidRows += parsed.invalidRows;
      } else {
        const parsed = parseAppleSessions(table, appId);
        if ('error' in parsed) throw new FormatError({ missing: parsed.missing });
        for (const [date, n] of parsed.byDate) sessions.set(date, (sessions.get(date) ?? 0) + n);
        invalidRows += parsed.invalidRows;
      }
    }
    if (Object.keys(unknownTypes).length || invalidRows) {
      log.warn('apple stats rows skipped', { kind, instance: instance.id, unknownTypes, invalidRows });
    }
    // Fail closed on values: every valid row of the app adds its Date, so rows without any Date mean that none of
    // the app's rows parsed (a Date or count format we do not read) or that no row is the app's (an App Apple
    // Identifier written differently). Marking such an instance processed would drop its data for good.
    const parsedDates = kind === 'downloads' ? downloads.size : sessions.size;
    if (fileRows > 0 && parsedDates === 0) {
      throw new FormatError({
        detail: invalidRows
          ? `no row has a valid Date and integer ${kind === 'downloads' ? 'Counts' : 'Unique Devices'} (${invalidRows} of ${fileRows} rows invalid)`
          : `none of the ${fileRows} rows is for App Apple Identifier ${appId}`,
      });
    }
    return kind === 'downloads' ? downloadsRows(downloads, instance.processingDate) : sessionsRows(sessions, instance.processingDate);
  }

  async function fetchReport(
    kind: AppleReportKind,
    input: AppleStatsInput,
    reportId: string,
    resolvedNow: boolean,
  ): Promise<AppleReportOutcome | 'stale_id'> {
    let instances: Instance[];
    try {
      instances = await listInstances(reportId);
    } catch (e) {
      // a cached id that no longer exists is resolved again by name
      if (!resolvedNow && isStoreError(e) && e.kind === 'not_found') return 'stale_id';
      throw e;
    }
    const max = input.maxInstances ?? DEFAULT_MAX_INSTANCES;
    const seen = input.seen[kind] ?? {};
    const todo = [...instances]
      .sort(compareInstances)
      .slice(-max)
      .filter((i) => !(i.id in seen));
    const rows: StatsDailyRow[] = [];
    const processed: { id: string; processingDate: string }[] = [];
    for (const instance of todo) {
      try {
        const bodies = await downloadInstance(instance.id);
        rows.push(...(await parseInstance(kind, input.appId, instance, bodies)));
        processed.push({ id: instance.id, processingDate: instance.processingDate });
      } catch (e) {
        if (e instanceof FormatError) {
          log.warn('apple stats report format', { kind, instance: instance.id, missing: e.missing, detail: e.detail });
          return { error: formatErrorJson(kind, e) };
        }
        if (e instanceof InstanceSkipped) {
          log.warn('apple stats instance skipped', { kind, instance: instance.id, reason: e.message });
          continue;
        }
        throw e;
      }
    }
    return { reportId, rows: latestRows(rows), processed };
  }

  async function fetchStats(input: AppleStatsInput): Promise<AppleStatsResult> {
    const kinds: AppleReportKind[] = ['downloads', 'sessions'];
    const ids: Partial<Record<AppleReportKind, string>> = { ...input.reportIds };
    const outcomes: Partial<Record<AppleReportKind, AppleReportOutcome>> = {};

    const resolve = async (wanted: AppleReportKind[]) => {
      const picks = await resolveReports(input.requestId, wanted);
      for (const kind of wanted) {
        const pick = picks[kind];
        if (!pick) continue;
        if ('error' in pick) outcomes[kind] = { error: reportPickError(kind, pick), candidates: pick.candidates };
        else ids[kind] = pick.id;
      }
    };

    const missing = kinds.filter((k) => !ids[k]);
    const resolvedNow = new Set<AppleReportKind>(missing);
    if (missing.length) await resolve(missing);

    for (const kind of kinds) {
      if (outcomes[kind]) continue;
      let id = ids[kind];
      if (!id) continue;
      let outcome = await fetchReport(kind, input, id, resolvedNow.has(kind));
      if (outcome === 'stale_id') {
        delete ids[kind];
        await resolve([kind]);
        id = ids[kind];
        if (outcomes[kind] || !id) continue;
        outcome = await fetchReport(kind, input, id, true);
        if (outcome === 'stale_id') throw new StoreError({ kind: 'not_found', store: 'apple', op: OP_FETCH, message: 'Report not found' });
      }
      outcomes[kind] = outcome;
    }

    const reports = {
      downloads: outcomes.downloads ?? { error: reportPickError('downloads', { error: 'report_not_found', candidates: [] }) },
      sessions: outcomes.sessions ?? { error: reportPickError('sessions', { error: 'report_not_found', candidates: [] }) },
    };
    return { reports, rateLimit: client.rateLimit() };
  }

  // ── setup (the only stats mutation; the caller audits 'apple.stats.setup', ADR-0019) ───────────────────────

  async function ensureStatsSetup(appId: string, existing: AppleStatsRequest | null): Promise<AppleStatsRequest> {
    if (existing && !existing.stoppedDueToInactivity) return existing;
    if (existing) {
      try {
        await client.send(OP_SETUP, 'DELETE', `/v1/analyticsReportRequests/${seg(existing.id)}`);
      } catch (e) {
        // already gone: create the new one anyway
        if (!isStoreError(e) || e.kind !== 'not_found') throw e;
      }
    }
    const body = {
      data: {
        type: 'analyticsReportRequests',
        attributes: { accessType: 'ONGOING' },
        relationships: { app: { data: { type: 'apps', id: appId } } },
      },
    };
    try {
      const doc = await client.send(OP_SETUP, 'POST', '/v1/analyticsReportRequests', body);
      const created = doc?.data[0];
      if (!created) throw unexpectedResponse(OP_SETUP, 'no request in the 201 body');
      return toRequest(created);
    } catch (e) {
      if (!isStoreError(e) || e.kind !== 'state_conflict' || e.httpStatus !== 409) throw e;
      // 409: a request exists after all (created elsewhere, or a list that lagged): use it
      const found = (await listRequests(OP_SETUP, appId)).find((r) => !r.stoppedDueToInactivity);
      if (found) return found;
      throw e;
    }
  }

  return { findStatsRequest, ensureStatsSetup, fetchStats };
}
