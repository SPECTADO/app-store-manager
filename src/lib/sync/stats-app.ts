import { and, eq, gte, inArray, like, max, min, sql } from 'drizzle-orm';
import { appStats, appStatsDaily, products, storeAccounts, storeApps } from '@/db/schema';
import type { AppStatsRow, NewAppStatsRow, StoreAccountRow, StoreAppRow } from '@/db/schema';
import { SYSTEM_ACTOR, withAudit } from '@/lib/audit/audit';
import { db } from '@/lib/db';
import type { AppDb } from '@/lib/db';
import { summarizeApple, summarizePlay } from '@/lib/domain/stats/aggregate';
import type { StatsSummary } from '@/lib/domain/stats/aggregate';
import { addDays, playMonths, ptDate, utcDate } from '@/lib/domain/stats/dates';
import { REASON_STATUS, combineReasons, reasonStatus } from '@/lib/domain/stats/labels';
import { classifyStatsError, reportErrorReason } from '@/lib/domain/stats/status';
import type { StatsPhase } from '@/lib/domain/stats/status';
import type {
  AppleReportKind,
  DailyPoint,
  StatsCursor,
  StatsDailyRow,
  StatsMetric,
  StatsReason,
  StatsSource,
} from '@/lib/domain/stats/types';
import type { AccountHealth, Actor, SnapshotError, SystemActor } from '@/lib/domain/types';
import { log, redact } from '@/lib/log';
import { runtime } from '@/lib/runtime';
import type { AppleStatsRequest, AppleStatsResult } from '@/lib/stores/apple/types';
import { StoreError, isStoreError } from '@/lib/stores/errors';
import type { StoreErrorJson, StoreName } from '@/lib/stores/errors';
import type { PlayStatsResult } from '@/lib/stores/google/types';
import { registry } from '@/lib/stores/registry';
import { APPLE_DEFERRAL_MS } from '@/lib/sync/run-all';

/**
 * Usage stats of one store app (docs/design/stats.md §5). Reads the store through the registry, writes
 * `app_stats_daily` and the `app_stats` summary row, never throws for store errors (they become the row's
 * status / reason; values are never erased). `ensureStatsSetup` is called only here (ADR-0019): pending-first
 * withAudit, as SYSTEM_ACTOR unless a user triggered the run, guarded by "no usable request" and `setupBlocked`.
 */

export type StatsTrigger = 'schedule' | 'catchup' | 'manual';

export interface RefreshStatsOptions {
  /** the user of a manual refresh (audits a setup POST as them); scheduled runs audit as SYSTEM_ACTOR */
  actor?: Actor;
  /** ms epoch clock; tests inject a fake one */
  now?: () => number;
}

/** What the job needs besides the row. */
export interface StatsAppOutcome {
  /** the app's stats row after the run (null: the app no longer exists, or a deferral before any row) */
  row: AppStatsRow | null;
  /** rate limited or the Apple account is deferred: nothing was written; the catch-up timer retries */
  deferred: boolean;
  /** the credentials were rejected: the job writes the same error to the account's other apps without calls */
  stopAccount: boolean;
  /** the store error behind the state, if any */
  error: SnapshotError | null;
}

const DAY_MS = 86_400_000;
/** Apple report ids are re-resolved by name after this long. */
export const REPORT_IDS_TTL_MS = 7 * DAY_MS;
/** `cursor.apple.seen` keeps instances whose processingDate is at most this many days old (retention 35 days). */
export const SEEN_RETENTION_DAYS = 36;
/** No data this long after the request was created → error no_data_after_72h (pending collecting before). */
export const NO_DATA_AFTER_MS = 72 * 3_600_000;
const APPLE_SUMMARY_DAYS = 40;
const PLAY_SUMMARY_DAYS = 45;

const APPLE_METRICS: StatsMetric[] = ['apple_first_time_downloads', 'apple_redownloads', 'apple_active_devices'];
const APPLE_DOWNLOAD_METRICS: StatsMetric[] = ['apple_first_time_downloads', 'apple_redownloads'];
const PLAY_METRICS: StatsMetric[] = ['play_user_installs', 'play_active_devices'];
const REPORT_KINDS: AppleReportKind[] = ['downloads', 'sessions'];

// ── Entry point ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Refreshes the usage stats of one app. A second caller joins the run in flight (`runtime().stats.inflight`).
 * After shutdown() began it makes no store call and returns the stored row. Returns null if the app is gone.
 */
export async function refreshStats(
  storeAppId: string,
  trigger: StatsTrigger,
  opts: RefreshStatsOptions = {},
): Promise<AppStatsRow | null> {
  return (await refreshStatsOutcome(storeAppId, trigger, opts)).row;
}

/**
 * The entry of `runtime().stats.inflight`: the row promise (what shutdown and the runtime type know), carrying the
 * full outcome so a joiner (the job reaching an app a manual refresh is running, or the reverse) sees the deferral
 * and the account stop of the run it joined.
 */
type InflightStats = Promise<AppStatsRow | null> & { outcome?: Promise<StatsAppOutcome> };

/** refreshStats with the outcome details the job needs (deferral, account stop). */
export function refreshStatsOutcome(
  storeAppId: string,
  trigger: StatsTrigger,
  opts: RefreshStatsOptions = {},
): Promise<StatsAppOutcome> {
  const rt = runtime();
  const inflight = rt.stats.inflight;
  const running: InflightStats | undefined = inflight.get(storeAppId);
  if (running) {
    return running.outcome ?? running.then((row) => ({ row, deferred: false, stopAccount: false, error: null }));
  }
  if (rt.stop.signal.aborted) {
    return Promise.resolve({ row: readStats(storeAppId), deferred: false, stopAccount: false, error: null });
  }
  const now = opts.now ?? Date.now;
  // The async body only reaches its `finally` after an await, i.e. after the entry below is registered.
  const promise = (async () => {
    try {
      return await statsOnce(storeAppId, trigger, opts.actor ?? null, now);
    } finally {
      inflight.delete(storeAppId);
    }
  })();
  const entry: InflightStats = promise.then(
    (o) => o.row,
    () => null,
  );
  // a joiner never sees the first caller's rejection (a bug): it gets "nothing happened" like a gone app
  entry.outcome = promise.catch(() => ({ row: null, deferred: false, stopAccount: false, error: null }));
  inflight.set(storeAppId, entry);
  return promise;
}

export function readStats(storeAppId: string): AppStatsRow | null {
  return db().select().from(appStats).where(eq(appStats.storeAppId, storeAppId)).get() ?? null;
}

// ── Context and shared writes ──────────────────────────────────────────────────────────────────────────────

interface Ctx {
  app: StoreAppRow;
  /** full row: passed to the registry only */
  account: StoreAccountRow;
  productName: string;
  prev: AppStatsRow | null;
  trigger: StatsTrigger;
  actor: Actor | SystemActor;
  now: () => number;
  t0: number;
}

function loadApp(storeAppId: string): { app: StoreAppRow; account: StoreAccountRow; productName: string } | null {
  return (
    db()
      .select({ app: storeApps, account: storeAccounts, productName: products.name })
      .from(storeApps)
      .innerJoin(storeAccounts, eq(storeApps.storeAccountId, storeAccounts.id))
      .innerJoin(products, eq(storeApps.productId, products.id))
      .where(eq(storeApps.id, storeAppId))
      .get() ?? null
  );
}

async function statsOnce(
  storeAppId: string,
  trigger: StatsTrigger,
  actor: Actor | null,
  now: () => number,
): Promise<StatsAppOutcome> {
  const loaded = loadApp(storeAppId);
  if (!loaded) return { row: null, deferred: false, stopAccount: false, error: null };
  const ctx: Ctx = {
    ...loaded,
    prev: readStats(storeAppId),
    trigger,
    actor: actor ?? SYSTEM_ACTOR,
    now,
    t0: now(),
  };
  try {
    return ctx.app.store === 'apple' ? await appleOnce(ctx) : await googleOnce(ctx);
  } catch (e) {
    // a bug or a DB failure, not a classified store error: recorded like an unknown store error
    return fail(ctx, ctx.app.store === 'apple' ? 'fetch' : 'list', e);
  }
}

function toSnapshotError(e: unknown, store: StoreName, phase: StatsPhase, at: number): SnapshotError {
  if (isStoreError(e)) return { ...e.toJSON(), at };
  const message = e instanceof Error ? e.message : 'Unexpected error';
  const fallback = new StoreError({ kind: 'unknown', store, op: `stats.${phase}`, message: String(redact(message)) });
  return { ...fallback.toJSON(), at };
}

function currentHealth(accountId: string): AccountHealth {
  return (
    db().select({ health: storeAccounts.health }).from(storeAccounts).where(eq(storeAccounts.id, accountId)).get()
      ?.health ?? {}
  );
}

/** A transaction handle (better-sqlite3: synchronous). */
type Tx = Parameters<Parameters<AppDb['transaction']>[0]>[0];

/** Read-modify-write of the account's health inside `tx`. */
function patchHealthIn(tx: Tx, accountId: string, patch: (health: AccountHealth) => AccountHealth): void {
  const row = tx.select({ health: storeAccounts.health }).from(storeAccounts).where(eq(storeAccounts.id, accountId)).get();
  if (!row) return;
  tx.update(storeAccounts)
    .set({ health: patch({ ...row.health }) })
    .where(eq(storeAccounts.id, accountId))
    .run();
}

function patchHealth(accountId: string, patch: (health: AccountHealth) => AccountHealth): void {
  db().transaction((tx) => patchHealthIn(tx, accountId, patch));
}

type StatsValues = Omit<NewAppStatsRow, 'storeAppId' | 'manualAt'>;

/** Insert or update the summary row; `manualAt` is owned by the manual-refresh service and never touched here. */
function upsertStats(tx: Tx, storeAppId: string, values: StatsValues): void {
  tx.insert(appStats)
    .values({ storeAppId, ...values })
    .onConflictDoUpdate({ target: appStats.storeAppId, set: values })
    .run();
}

/**
 * One state for both metrics (setup needed, an app-level error): values, source and computedAt are kept.
 * `cursor` replaces the stored cursor when given.
 */
function writeState(ctx: Ctx, reason: StatsReason, error: SnapshotError | null, cursor?: StatsCursor): AppStatsRow | null {
  const at = ctx.now();
  const values = {
    status: REASON_STATUS[reason],
    reason,
    downloadsReason: reason,
    activeReason: reason,
    error,
    cursor: cursor ?? ctx.prev?.cursor ?? {},
    attemptedAt: new Date(at),
    durationMs: Math.max(0, at - ctx.t0),
  };
  db()
    .insert(appStats)
    .values({ storeAppId: ctx.app.id, ...values })
    .onConflictDoUpdate({ target: appStats.storeAppId, set: values })
    .run();
  return readStats(ctx.app.id);
}

/** Classifies a store error of `phase` (stats.md §3): defer (nothing written) or write the state. */
function fail(ctx: Ctx, phase: StatsPhase, e: unknown, cursor?: StatsCursor): StatsAppOutcome {
  const store = ctx.app.store;
  if (!isStoreError(e)) log.error('usage stats failed with an unexpected error', { storeAppId: ctx.app.id, error: e });
  const error = toSnapshotError(e, store, phase, ctx.now());
  const cls = classifyStatsError(store, phase, error);
  if (cls.effect === 'defer') {
    if (store === 'apple') {
      const until = ctx.now() + APPLE_DEFERRAL_MS;
      patchHealth(ctx.account.id, (h) => ({ ...h, deferredUntil: Math.max(h.deferredUntil ?? 0, until) }));
    }
    return { row: ctx.prev, deferred: true, stopAccount: false, error };
  }
  return { row: writeState(ctx, cls.reason, error, cursor), deferred: false, stopAccount: cls.stopAccount, error };
}

/**
 * The job's "auth stops the account": the same error on an app that is not called (values kept). Returns the row,
 * or null if the app is gone.
 */
export function recordStatsError(storeAppId: string, error: SnapshotError, now: () => number = Date.now): AppStatsRow | null {
  const loaded = loadApp(storeAppId);
  if (!loaded) return null;
  const at = now();
  const ctx: Ctx = { ...loaded, prev: readStats(storeAppId), trigger: 'schedule', actor: SYSTEM_ACTOR, now, t0: at };
  const cls = classifyStatsError(loaded.app.store, 'fetch', error);
  const reason = cls.effect === 'write' ? cls.reason : 'store_error';
  return writeState(ctx, reason, { ...error, at });
}

/** Status of the row from the two metric reasons; computedAt moves only when a metric is fine. */
function finalState(ctx: Ctx, downloadsReason: StatsReason | null, activeReason: StatsReason | null, at: number) {
  const { status, reason } = combineReasons(downloadsReason, activeReason);
  const anyOk = reasonStatus(downloadsReason) === 'ok' || reasonStatus(activeReason) === 'ok';
  return { status, reason, computedAt: anyOk ? new Date(at) : (ctx.prev?.computedAt ?? null) };
}

function summaryValues(s: StatsSummary) {
  return {
    downloads30d: s.downloads30d,
    downloadsDays: s.downloadsDays,
    downloadsAsOf: s.downloadsAsOf,
    redownloads30d: s.redownloads30d,
    activeDevices: s.activeDevices,
    activeDays: s.activeDays,
    activeAsOf: s.activeAsOf,
  };
}

function pointsOf(rows: { metric: StatsMetric; date: string; value: number }[], metric: StatsMetric): DailyPoint[] {
  return rows.filter((r) => r.metric === metric).map((r) => ({ date: r.date, value: r.value }));
}

// ── Apple ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Latest processingDate wins per (app, metric, date); `>=` lets a re-published instance replace (stats.md §2). */
function upsertAppleRows(tx: Tx, storeAppId: string, rows: StatsDailyRow[], fetchedAt: Date): void {
  for (const r of rows) {
    tx.insert(appStatsDaily)
      .values({ storeAppId, metric: r.metric, date: r.date, value: r.value, processingDate: r.processingDate, source: r.source, fetchedAt })
      .onConflictDoUpdate({
        target: [appStatsDaily.storeAppId, appStatsDaily.metric, appStatsDaily.date],
        set: { value: r.value, processingDate: r.processingDate, source: r.source, fetchedAt },
        setWhere: sql`excluded.processing_date >= ${appStatsDaily.processingDate}`,
      })
      .run();
  }
}

function pruneSeen(
  seen: NonNullable<NonNullable<StatsCursor['apple']>['seen']>,
  oldest: string,
): NonNullable<NonNullable<StatsCursor['apple']>['seen']> {
  const out: NonNullable<NonNullable<StatsCursor['apple']>['seen']> = {};
  for (const kind of REPORT_KINDS) {
    const entries = Object.entries(seen[kind] ?? {}).filter(([, pd]) => pd.slice(0, 10) >= oldest);
    if (entries.length > 0) out[kind] = Object.fromEntries(entries);
  }
  return out;
}

function maxOf(values: Iterable<string | null | undefined>): string | undefined {
  let best: string | undefined;
  for (const v of values) if (v && (best === undefined || v > best)) best = v;
  return best;
}

async function appleOnce(ctx: Ctx): Promise<StatsAppOutcome> {
  const { app, account, now } = ctx;
  if ((currentHealth(account.id).deferredUntil ?? 0) > now()) {
    return { row: ctx.prev, deferred: true, stopAccount: false, error: null };
  }
  const cursor: StatsCursor = { ...(ctx.prev?.cursor ?? {}) };
  let apple: NonNullable<StatsCursor['apple']> = { ...(cursor.apple ?? {}) };
  const withApple = (): StatsCursor => ({ ...cursor, apple: { ...apple } });

  // 1. the ONGOING request
  let store;
  let req: AppleStatsRequest | null;
  try {
    store = registry.apple(account);
    req = await store.findStatsRequest(app.storeRef);
  } catch (e) {
    return fail(ctx, 'find', e);
  }

  // 2. create it (or recreate a stopped one): the ADR-0019 exception
  if (!req || req.stoppedDueToInactivity) {
    const blocked = apple.setupBlocked;
    if (ctx.trigger !== 'manual' && blocked && blocked.secretUpdatedAt === account.secretUpdatedAt.getTime()) {
      return { row: writeState(ctx, 'admin_required', ctx.prev?.error ?? null), deferred: false, stopAccount: false, error: null };
    }
    const existing = req;
    const appleStore = store;
    try {
      req = await withAudit(
        {
          actor: ctx.actor,
          action: 'apple.stats.setup',
          target: `${ctx.productName} · Apple usage stats`,
          store: 'apple',
          productId: app.productId,
          storeAppId: app.id,
          storeAccountId: account.id,
          params: { appId: app.storeRef, mode: existing ? 'recreate' : 'create', trigger: ctx.trigger },
        },
        () => appleStore.ensureStatsSetup(app.storeRef, existing),
        now,
      );
      apple.requestedAt = now();
    } catch (e) {
      if (isStoreError(e) && e.kind === 'permission') {
        apple.setupBlocked = { secretUpdatedAt: account.secretUpdatedAt.getTime(), at: now() };
        return fail(ctx, 'setup', e, withApple());
      }
      return fail(ctx, 'setup', e);
    }
  }
  delete apple.setupBlocked;

  // 3. a new request (recreated here or outside the tool) invalidates everything tied to the old one (report ids,
  // their resolve time, seen instances); requestedAt (first seen, or created here) starts the 72 h collecting window
  if (apple.requestId !== req.id) apple = { requestId: req.id, requestedAt: now() };
  const cacheValid = (apple.reportsResolvedAt ?? 0) > now() - REPORT_IDS_TTL_MS;
  const reportIds = cacheValid ? { ...(apple.reportIds ?? {}) } : {};

  // 4. unseen instances of both reports
  let result: AppleStatsResult;
  try {
    result = await store.fetchStats({ appId: app.storeRef, requestId: req.id, reportIds, seen: apple.seen ?? {} });
  } catch (e) {
    return fail(ctx, 'fetch', e, withApple());
  }

  // 5. rows, cursor, summary and the rate-limit observation: one transaction (stats.md §5), so a failed write
  // leaves neither ingested rows behind a stale cursor nor calls the budget guard never sees
  const at = now();
  const today = utcDate(at);
  const seen = { ...(apple.seen ?? {}) };
  const ids = { ...reportIds };
  let anyResolved = false;
  let firstError: SnapshotError | null = null;
  const reportReason: Partial<Record<AppleReportKind, StatsReason>> = {};
  const ingest: StatsDailyRow[] = [];
  for (const kind of REPORT_KINDS) {
    const outcome = result.reports[kind];
    if ('error' in outcome) {
      const reason = reportErrorReason(outcome.error);
      reportReason[kind] = reason;
      if (reason === 'report_not_found') delete ids[kind];
      firstError ??= { ...(outcome.error as StoreErrorJson), at };
      if (outcome.candidates?.length) {
        log.warn('apple analytics report not matched', { storeAppId: app.id, kind, candidates: outcome.candidates });
      }
      continue;
    }
    ingest.push(...outcome.rows);
    ids[kind] = outcome.reportId;
    anyResolved = true;
    seen[kind] = { ...(seen[kind] ?? {}), ...Object.fromEntries(outcome.processed.map((p) => [p.id, p.processingDate])) };
  }
  apple.reportIds = ids;
  if (!cacheValid && anyResolved) apple.reportsResolvedAt = at;
  apple.seen = pruneSeen(seen, addDays(today, -SEEN_RETENTION_DAYS));
  const appleCursor = apple;

  db().transaction((tx) => {
    upsertAppleRows(tx, app.id, ingest, new Date(at));
    const agg = tx
      .select({
        metric: appStatsDaily.metric,
        firstDate: min(appStatsDaily.date),
        lastDate: max(appStatsDaily.date),
        maxPd: max(appStatsDaily.processingDate),
      })
      .from(appStatsDaily)
      .where(and(eq(appStatsDaily.storeAppId, app.id), inArray(appStatsDaily.metric, APPLE_METRICS)))
      .groupBy(appStatsDaily.metric)
      .all();
    const ofMetrics = (metrics: StatsMetric[]) => agg.filter((r) => metrics.includes(r.metric));
    const firstDataDate = agg.reduce<string | null>((m, r) => (r.firstDate && (m === null || r.firstDate < m) ? r.firstDate : m), null);
    const maxPdOf = (metrics: StatsMetric[], kind: AppleReportKind) =>
      maxOf([...ofMetrics(metrics).map((r) => r.maxPd), ...Object.values(appleCursor.seen?.[kind] ?? {})]);
    const maxProcessing: Partial<Record<AppleReportKind, string>> = {};
    const pdDownloads = maxPdOf(APPLE_DOWNLOAD_METRICS, 'downloads');
    const pdSessions = maxPdOf(['apple_active_devices'], 'sessions');
    if (pdDownloads) maxProcessing.downloads = pdDownloads;
    if (pdSessions) maxProcessing.sessions = pdSessions;

    // A window ends at min(cap, newest date of its metric) and the cap is at most a lag before the newest
    // processingDate, which is after every data date: so each window lies within APPLE_SUMMARY_DAYS before the
    // older of today and its metric's newest date (an app whose data stopped weeks ago still sums 30 full dates).
    const newestOf = (metrics: StatsMetric[]) => maxOf(ofMetrics(metrics).map((r) => r.lastDate));
    const anchor = [newestOf(APPLE_DOWNLOAD_METRICS), newestOf(['apple_active_devices'])].reduce<string>(
      (m, d) => (d && d < m ? d : m),
      today,
    );
    const rows = tx
      .select({ metric: appStatsDaily.metric, date: appStatsDaily.date, value: appStatsDaily.value })
      .from(appStatsDaily)
      .where(
        and(
          eq(appStatsDaily.storeAppId, app.id),
          inArray(appStatsDaily.metric, APPLE_METRICS),
          gte(appStatsDaily.date, addDays(anchor, -APPLE_SUMMARY_DAYS)),
        ),
      )
      .all();

    const summary = summarizeApple({
      firstTime: pointsOf(rows, 'apple_first_time_downloads'),
      redownloads: pointsOf(rows, 'apple_redownloads'),
      active: pointsOf(rows, 'apple_active_devices'),
      maxProcessing,
      sessionsOk: !('error' in result.reports.sessions) && Object.keys(appleCursor.seen?.sessions ?? {}).length > 0,
      firstDataDate,
      nowMs: at,
    });
    const noData: StatsReason = at - (appleCursor.requestedAt ?? at) >= NO_DATA_AFTER_MS ? 'no_data_after_72h' : 'collecting';
    const downloadsReason =
      reportReason.downloads ?? summary.downloadsReason ?? (summary.downloads30d === null ? noData : null);
    const activeReason = reportReason.sessions ?? summary.activeReason ?? (summary.activeDevices === null ? noData : null);

    upsertStats(tx, app.id, {
      ...finalState(ctx, downloadsReason, activeReason, at),
      downloadsReason,
      activeReason,
      ...summaryValues(summary),
      source: 'apple_analytics',
      error: firstError,
      cursor: withApple(),
      attemptedAt: new Date(at),
      durationMs: Math.max(0, at - ctx.t0),
    });
    if (result.rateLimit) {
      const rateLimit = { ...result.rateLimit, at };
      patchHealthIn(tx, account.id, (h) => ({ ...h, rateLimit }));
    }
  });
  return { row: readStats(app.id), deferred: false, stopAccount: false, error: firstError };
}

// ── Google ─────────────────────────────────────────────────────────────────────────────────────────────────

/** 'yyyyMM' → the LIKE pattern of its dates. */
const monthPattern = (month: string) => `${month.slice(0, 4)}-${month.slice(4, 6)}-%`;

/** Play revises rows: a changed month file replaces all of that month's rows (stats.md §2). */
function replaceMonths(tx: Tx, storeAppId: string, result: PlayStatsResult, fetchedAt: Date): void {
  for (const m of result.months.filter((month) => month.changed)) {
    tx.delete(appStatsDaily)
      .where(
        and(
          eq(appStatsDaily.storeAppId, storeAppId),
          inArray(appStatsDaily.metric, PLAY_METRICS),
          like(appStatsDaily.date, monthPattern(m.month)),
        ),
      )
      .run();
    for (const r of m.rows) {
      tx.insert(appStatsDaily)
        .values({ storeAppId, metric: r.metric, date: r.date, value: r.value, processingDate: r.processingDate, source: r.source, fetchedAt })
        .onConflictDoUpdate({
          target: [appStatsDaily.storeAppId, appStatsDaily.metric, appStatsDaily.date],
          set: { value: r.value, processingDate: r.processingDate, source: r.source, fetchedAt },
        })
        .run();
    }
  }
}

async function googleOnce(ctx: Ctx): Promise<StatsAppOutcome> {
  const { app, account, now } = ctx;
  const bucket = account.gcsBucketId;
  if (!bucket) {
    return { row: writeState(ctx, 'bucket_missing', null), deferred: false, stopAccount: false, error: null };
  }
  const cursor: StatsCursor = { ...(ctx.prev?.cursor ?? {}) };
  const known = { ...(cursor.google?.months ?? {}) };
  const todayPt = ptDate(ctx.t0);
  let result: PlayStatsResult;
  try {
    const store = registry.google(account);
    result = await store.fetchStats({ pkg: app.storeRef, bucket, months: playMonths(todayPt), known });
  } catch (e) {
    return fail(ctx, 'list', e);
  }

  const at = now();
  for (const m of result.months) {
    if (m.object && m.generation) known[m.month] = { object: m.object, generation: m.generation };
  }
  cursor.google = { ...(cursor.google ?? {}), months: known };

  // changed months, cursor and summary: one transaction (stats.md §5), so the generations never run ahead of the rows
  db().transaction((tx) => {
    replaceMonths(tx, app.id, result, new Date(at));
    // the window ends at the newest installs date, which can be older than today (an app that stopped reporting)
    const newestInstall = tx
      .select({ date: max(appStatsDaily.date) })
      .from(appStatsDaily)
      .where(and(eq(appStatsDaily.storeAppId, app.id), eq(appStatsDaily.metric, 'play_user_installs')))
      .get()?.date;
    const anchor = newestInstall && newestInstall < todayPt ? newestInstall : todayPt;
    const rows = tx
      .select({ metric: appStatsDaily.metric, date: appStatsDaily.date, value: appStatsDaily.value, source: appStatsDaily.source })
      .from(appStatsDaily)
      .where(
        and(
          eq(appStatsDaily.storeAppId, app.id),
          inArray(appStatsDaily.metric, PLAY_METRICS),
          gte(appStatsDaily.date, addDays(anchor, -PLAY_SUMMARY_DAYS)),
        ),
      )
      .all();
    const newestMonth = [...result.months].sort((a, b) => b.month.localeCompare(a.month)).find((m) => m.file !== null);
    let source: StatsSource | null = null;
    if (newestMonth?.file) source = newestMonth.file === 'country' ? 'play_country' : 'play_overview';
    else {
      const newestRow = rows.reduce<(typeof rows)[number] | null>((n, r) => (n === null || r.date > n.date ? r : n), null);
      source = newestRow?.source ?? null;
    }
    const summary = summarizePlay({
      installs: pointsOf(rows, 'play_user_installs'),
      active: pointsOf(rows, 'play_active_devices'),
      source,
    });
    const noFiles = summary.downloads30d === null;
    const downloadsReason: StatsReason | null = noFiles ? 'no_files' : null;
    const activeReason: StatsReason | null = noFiles ? 'no_files' : summary.activeReason;

    upsertStats(tx, app.id, {
      ...finalState(ctx, downloadsReason, activeReason, at),
      downloadsReason,
      activeReason,
      ...summaryValues(summary),
      source,
      error: null,
      cursor,
      attemptedAt: new Date(at),
      durationMs: Math.max(0, at - ctx.t0),
    });
  });
  return { row: readStats(app.id), deferred: false, stopAccount: false, error: null };
}
