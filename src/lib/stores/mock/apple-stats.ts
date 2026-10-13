import {
  type AppleReportRef,
  APPLE_REPORT_CATEGORY,
  compareInstances,
  latestRows,
  pickReport,
  reportPickError,
} from '@/lib/domain/stats/apple-reports';
import { addDays, utcDate } from '@/lib/domain/stats/dates';
import type { AppleReportKind, StatsDailyRow, StatsMetric } from '@/lib/domain/stats/types';
import type { AppleStatsMethods } from '@/lib/stores/apple/interface';
import type { AppleReportOutcome, AppleStatsRequest } from '@/lib/stores/apple/types';
import { isStoreError } from '@/lib/stores/errors';
import {
  MOCK_ANALYTICS_REPORTS,
  MOCK_STATS,
  type MockAppleStats,
  type MockBegin,
  type MockWorld,
  mockStatValue,
} from './fixture';
import { mockError, nextId, recordCall, throwFault } from './world';

/**
 * MOCK Apple usage stats (docs/design/stats.md §8) over `world.stats.apple` (seeded in fixture.ts) and
 * `mockStatValue`. `begin` is the mock adapter's shared preamble (call log, bad-key auth, due transitions, injected
 * faults on the method name).
 *
 * Instances are derived from the clock, never stored: one DAILY instance per mock day D at 06:00 UTC, holding D−2
 * (final) and D−1 (provisional: × MOCK_STATS.provisionalFactor, replaced by the next day's instance). A request
 * with `createdAt: null` has MOCK_STATS.historyDays of instances; a request created in the mock gets its first
 * instance 3 × reviewDelayMs after creation, then one per day. Fault hooks besides the method names:
 * - `apple.instance.republish` (consumed by the next fetchStats of any app): adds, for both reports of that app, an
 *   instance with the newest existing processingDate and corrected values (× MOCK_REPUBLISH_FACTOR).
 * - `fetchStats.instance`: the next instance download fails with the fault's kind; auth / rate_limited /
 *   transient fail the call (like LIVE), any other kind skips that instance (not in `processed`).
 * Every downloaded instance is logged in `world.calls` as op `fetchStats.instance`, args `[kind, instanceId]`.
 */

const RATE_LIMIT = { limit: 3500, remaining: 3500 };
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** value factor of a republished instance */
export const MOCK_REPUBLISH_FACTOR = 1.05;
export const MOCK_REPUBLISH_FAULT = 'apple.instance.republish';
const FATAL_KINDS: readonly string[] = ['auth', 'rate_limited', 'transient'];

const FORBIDDEN = {
  code: 'FORBIDDEN_ERROR',
  title: 'This request is forbidden for security reasons',
  detail: 'The API key in use does not allow this request',
};

interface MockInstance {
  id: string;
  processingDate: string;
  /** multiplier on every value (republished instances) */
  factor: number;
}

/** The reports a mock request lists, ids `r<n>-<requestId>` (names as observed live). */
export function mockReportRefs(requestId: string): AppleReportRef[] {
  return MOCK_ANALYTICS_REPORTS.map((r) => ({ id: `r${r.n}-${requestId}`, name: r.name, category: r.category }));
}

/** Instance id of report `reportId` for processing day `date`. */
export const mockInstanceId = (reportId: string, date: string) => `${reportId}-${date}`;

/** The newest processing day whose 06:00 UTC instance exists at `nowMs`. */
function newestDay(nowMs: number): string {
  return utcDate(nowMs - MOCK_STATS.instanceHourUtc * HOUR_MS);
}

/** Processing days of the request's instances at `nowMs`, ascending. */
export function mockInstanceDays(
  request: { createdAt: number | null },
  nowMs: number,
  reviewDelayMs: number,
): string[] {
  const last = newestDay(nowMs);
  let first: string;
  if (request.createdAt === null) {
    first = addDays(last, -(MOCK_STATS.historyDays - 1));
  } else {
    const firstAt = request.createdAt + MOCK_STATS.firstInstanceDelayReviews * reviewDelayMs;
    if (nowMs < firstAt) return [];
    first = utcDate(firstAt);
  }
  const days: string[] = [];
  // the first instance of a new request may land before 06:00 of its day: it counts as that day's instance
  const firstMs = Date.parse(`${first}T00:00:00Z`);
  const lastMs = Math.max(firstMs, Date.parse(`${last}T00:00:00Z`));
  for (let t = firstMs; t <= lastMs; t += DAY_MS) days.push(utcDate(t));
  return days;
}

function scaled(value: number | null, factor: number): number | null {
  return value === null ? null : Math.max(0, Math.round(value * factor));
}

/** The rows one mock instance holds for `appId`. */
function instanceRows(
  kind: AppleReportKind,
  appId: string,
  stats: MockAppleStats,
  instance: MockInstance,
): StatsDailyRow[] {
  const dates: [string, number][] = [
    [addDays(instance.processingDate, -2), 1],
    [addDays(instance.processingDate, -1), MOCK_STATS.provisionalFactor],
  ];
  const metrics: StatsMetric[] =
    kind === 'downloads' ? ['apple_first_time_downloads', 'apple_redownloads'] : ['apple_active_devices'];
  const rows: StatsDailyRow[] = [];
  for (const [date, provisional] of dates) {
    for (const metric of metrics) {
      if (metric === 'apple_active_devices' && stats.sessionsBelowThreshold) continue;
      const value = scaled(mockStatValue(appId, metric, date), provisional * instance.factor);
      if (value === null) continue;
      rows.push({ metric, date, value, processingDate: instance.processingDate, source: 'apple_analytics' });
    }
  }
  return rows;
}

export function createMockAppleStatsMethods(begin: MockBegin): AppleStatsMethods {
  const appOf = (w: MockWorld, op: string, appId: string) => {
    if (!w.apple[appId]) throw mockError('apple', op, 'not_found', `There is no app with id '${appId}'`, { code: 'NOT_FOUND' });
  };

  const statsOf = (w: MockWorld, appId: string): MockAppleStats => {
    w.stats.apple[appId] ??= { request: null, setup: 'ok', sessionsBelowThreshold: false, republished: [] };
    return w.stats.apple[appId];
  };

  const publicRequest = (r: { id: string; stoppedDueToInactivity: boolean }): AppleStatsRequest => ({
    id: r.id,
    stoppedDueToInactivity: r.stoppedDueToInactivity,
  });

  /** Consumes one `apple.instance.republish` fault, if any, into `stats.republished`. */
  function applyRepublishFault(w: MockWorld, appId: string, stats: MockAppleStats, requestId: string, days: string[]) {
    const fault = w.faults.find((f) => f.times > 0 && (f.op === MOCK_REPUBLISH_FAULT || f.op === `apple:${MOCK_REPUBLISH_FAULT}`));
    const newest = days[days.length - 1];
    if (!fault || !newest) return;
    fault.times -= 1;
    for (const kind of ['downloads', 'sessions'] as const) {
      const pick = pickReport(mockReportRefs(requestId), kind);
      if ('error' in pick) continue;
      const instanceId = `${mockInstanceId(pick.id, newest)}-r${nextId(w)}`;
      stats.republished.push({ report: kind, instanceId, processingDate: newest, factor: MOCK_REPUBLISH_FACTOR });
    }
    recordCall(w, 'apple', MOCK_REPUBLISH_FAULT, [appId, newest]);
  }

  return {
    async findStatsRequest(appId) {
      const op = 'findStatsRequest';
      const w = begin(op, [appId]);
      appOf(w, op, appId);
      const request = w.stats.apple[appId]?.request;
      return request ? publicRequest(request) : null;
    },

    async ensureStatsSetup(appId, existing) {
      const op = 'ensureStatsSetup';
      const w = begin(op, [appId, existing]);
      appOf(w, op, appId);
      if (existing && !existing.stoppedDueToInactivity) return { ...existing };
      const stats = statsOf(w, appId);
      // DELETE and POST both need the Admin role
      if (stats.setup === 'forbidden') {
        throw mockError('apple', op, 'permission', FORBIDDEN.detail, { code: FORBIDDEN.code, httpStatus: 403 });
      }
      if (existing && stats.request?.id === existing.id) stats.request = null;
      // 409 → re-list: a usable request already exists
      if (stats.request && !stats.request.stoppedDueToInactivity) return publicRequest(stats.request);
      const id = `mock-req-${nextId(w)}`;
      stats.request = { id, stoppedDueToInactivity: false, createdAt: w.clock() };
      stats.republished = [];
      return { id, stoppedDueToInactivity: false };
    },

    async fetchStats(input) {
      const op = 'fetchStats';
      const w = begin(op, [input]);
      appOf(w, op, input.appId);
      const stats = w.stats.apple[input.appId];
      const request = stats?.request;
      if (!stats || !request || request.id !== input.requestId) {
        throw mockError('apple', op, 'not_found', `There is no analyticsReportRequest with id '${input.requestId}'`, {
          code: 'NOT_FOUND',
        });
      }
      const refs = mockReportRefs(request.id);
      const known = new Set(refs.map((r) => r.id));
      const days = mockInstanceDays(request, w.clock(), w.reviewDelayMs);
      applyRepublishFault(w, input.appId, stats, request.id, days);
      const daySet = new Set(days);

      const report = (kind: AppleReportKind): AppleReportOutcome => {
        let reportId = input.reportIds[kind];
        if (!reportId || !known.has(reportId)) {
          const pick = pickReport(refs, kind);
          if ('error' in pick) return { error: reportPickError(kind, pick), candidates: pick.candidates };
          reportId = pick.id;
        }
        const category = refs.find((r) => r.id === reportId)?.category;
        if (category !== APPLE_REPORT_CATEGORY[kind]) {
          // a cached id of the other report: the LIVE adapter would read a file without the needed columns
          const pick = pickReport(refs, kind);
          if ('error' in pick) return { error: reportPickError(kind, pick), candidates: pick.candidates };
          reportId = pick.id;
        }
        const instances: MockInstance[] = [
          ...days.map((d) => ({ id: mockInstanceId(reportId, d), processingDate: d, factor: 1 })),
          ...stats.republished
            .filter((r) => r.report === kind && daySet.has(r.processingDate))
            .map((r) => ({ id: r.instanceId, processingDate: r.processingDate, factor: r.factor })),
        ].sort(compareInstances);
        const seen = input.seen[kind] ?? {};
        const todo = instances.slice(-(input.maxInstances ?? 40)).filter((i) => !(i.id in seen));
        const rows: StatsDailyRow[] = [];
        const processed: { id: string; processingDate: string }[] = [];
        for (const instance of todo) {
          recordCall(w, 'apple', 'fetchStats.instance', [kind, instance.id]);
          try {
            throwFault(w, 'apple', 'fetchStats.instance');
          } catch (e) {
            if (isStoreError(e) && !FATAL_KINDS.includes(e.kind)) continue;
            throw e;
          }
          rows.push(...instanceRows(kind, input.appId, stats, instance));
          processed.push({ id: instance.id, processingDate: instance.processingDate });
        }
        return { reportId, rows: latestRows(rows), processed };
      };

      return { reports: { downloads: report('downloads'), sessions: report('sessions') }, rateLimit: { ...RATE_LIMIT } };
    },
  };
}
