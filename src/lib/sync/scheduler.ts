import { Cron } from 'croner';
import { lt, or } from 'drizzle-orm';
import { appStatsDaily, invites, sessions } from '@/db/schema';
import { db } from '@/lib/db';
import { addDays, utcDate } from '@/lib/domain/stats/dates';
import { env } from '@/lib/env';
import { log, logError } from '@/lib/log';
import { runtime } from '@/lib/runtime';
import { runCycle } from '@/lib/sync/run-all';
import { runStatsCycle } from '@/lib/sync/stats-job';
import type { StatsCycleTrigger } from '@/lib/sync/stats-job';

/**
 * Scheduler (sync.md §1). Both cron jobs and the first-cycle timer live on runtime(), because instrumentation.ts is
 * bundled separately from route code. `protect` stops croner from starting a cycle while the previous one runs.
 */

export const FIRST_CYCLE_DELAY_MS = 15_000;
export const HOUSEKEEPING_PATTERN = '15 3 * * *';
/** the usage-stats catch-up runs this long after boot (stats.md §5) */
export const STATS_CATCHUP_DELAY_MS = 120_000;
/** app_stats_daily rows older than this many days (UTC) are deleted by housekeeping */
export const STATS_DAILY_RETENTION_DAYS = 400;
const INVITE_RETENTION_MS = 7 * 86_400_000;
const SHUTDOWN_WAIT_MS = 10_000;

export interface StatsSchedulerOptions {
  /** the stats cycle body; tests inject a controllable one */
  run?: (trigger: StatsCycleTrigger) => Promise<unknown>;
  /** default env().STATS_CRON (UTC) */
  pattern?: string;
  catchupDelayMs?: number;
}

export interface SchedulerOptions {
  /** the cycle body; tests inject a controllable one */
  run?: () => Promise<unknown>;
  intervalMinutes?: number;
  firstCycleDelayMs?: number;
  /** the usage-stats job (started when STATS_ENABLED); false skips it */
  stats?: StatsSchedulerOptions | false;
}

export function startScheduler(opts: SchedulerOptions = {}): void {
  const rt = runtime();
  const status = rt.scheduler;
  if (status.job) return;
  const run = opts.run ?? (() => runCycle());
  const minutes = opts.intervalMinutes ?? env().SYNC_INTERVAL_MINUTES;
  status.enabled = true;
  status.job = new Cron(`*/${minutes} * * * *`, { protect: true, catch: (e) => logError(e, 'scheduled job failed'), unref: true }, async () => {
    await run();
  });
  status.housekeepingJob = new Cron(HOUSEKEEPING_PATTERN, { protect: true, catch: (e) => logError(e, 'scheduled job failed'), unref: true }, () => {
    runHousekeeping();
  });
  status.nextRun = status.job.nextRun()?.getTime() ?? null;
  // The first cycle runs shortly after boot so register() stays fast.
  const timer = setTimeout(() => {
    rt.timers.delete(timer);
    run().catch(logError);
  }, opts.firstCycleDelayMs ?? FIRST_CYCLE_DELAY_MS);
  timer.unref();
  rt.timers.add(timer);
  log.info('scheduler started', { intervalMinutes: minutes });
  if (opts.stats !== false && env().STATS_ENABLED) startStatsJob(opts.stats ?? {});
}

/**
 * The daily usage-stats job (stats.md §5): `STATS_CRON` in UTC with `protect` (no overlap), plus one catch-up
 * 2 minutes after boot that runs only apps not attempted in the last 24 h. Both live on runtime().stats; a second
 * call is a no-op (the runtime object is the globalThis guard).
 */
export function startStatsJob(opts: StatsSchedulerOptions = {}): void {
  const s = runtime().stats;
  if (s.job) return;
  const run = opts.run ?? ((trigger: StatsCycleTrigger) => runStatsCycle({ trigger }));
  const pattern = opts.pattern ?? env().STATS_CRON;
  s.enabled = true;
  s.job = new Cron(
    pattern,
    { protect: true, timezone: 'UTC', unref: true, catch: (e) => logError(e, 'usage stats job failed') },
    async () => {
      await run('schedule');
    },
  );
  s.nextRun = s.job.nextRun()?.getTime() ?? null;
  if (s.catchupTimer) clearTimeout(s.catchupTimer);
  const timer = setTimeout(() => {
    if (runtime().stats.catchupTimer === timer) runtime().stats.catchupTimer = null;
    run('catchup').catch((e) => logError(e, 'usage stats catch-up failed'));
  }, opts.catchupDelayMs ?? STATS_CATCHUP_DELAY_MS);
  timer.unref();
  s.catchupTimer = timer;
  log.info('usage stats job started', { cron: pattern });
}

export function stopStatsJob(): void {
  const s = runtime().stats;
  s.job?.stop();
  s.job = null;
  if (s.catchupTimer) clearTimeout(s.catchupTimer);
  s.catchupTimer = null;
  s.enabled = false;
  s.nextRun = null;
}

export function stopScheduler(): void {
  const rt = runtime();
  rt.scheduler.job?.stop();
  rt.scheduler.housekeepingJob?.stop();
  rt.scheduler.job = null;
  rt.scheduler.housekeepingJob = null;
  rt.scheduler.enabled = false;
  rt.scheduler.nextRun = null;
  for (const t of rt.timers) clearTimeout(t);
  rt.timers.clear();
  stopStatsJob();
}

export interface HousekeepingResult {
  sessions: number;
  invites: number;
  /** app_stats_daily rows dated more than 400 days ago (UTC) */
  statsDaily: number;
}

/**
 * Daily job (db-schema.md §5): expired sessions, invites expired more than 7 days ago, usage-stats daily rows older
 * than 400 days (stats.md §5), WAL checkpoint.
 */
export function runHousekeeping(now: () => number = Date.now): HousekeepingResult {
  const at = now();
  const result = {
    sessions: db()
      .delete(sessions)
      .where(or(lt(sessions.expiresAt, new Date(at)), lt(sessions.absoluteExpiresAt, new Date(at))))
      .run().changes,
    invites: db()
      .delete(invites)
      .where(lt(invites.expiresAt, new Date(at - INVITE_RETENTION_MS)))
      .run().changes,
    statsDaily: db()
      .delete(appStatsDaily)
      .where(lt(appStatsDaily.date, addDays(utcDate(at), -STATS_DAILY_RETENTION_DAYS)))
      .run().changes,
  };
  try {
    db().$client.pragma('wal_checkpoint(TRUNCATE)');
  } catch (e) {
    logError(e, 'wal checkpoint failed');
  }
  log.info('housekeeping done', { ...result });
  return result;
}

/**
 * Everything shutdown() and a restore wait for: the running sync, stats and backup cycles, in-flight refreshApp /
 * refreshStats runs and running store actions.
 */
function pendingWork(includeRestore: boolean): Promise<unknown>[] {
  const rt = runtime();
  return [
    ...(includeRestore && rt.backup.restore ? [rt.backup.restore] : []),
    ...(rt.scheduler.cycle ? [rt.scheduler.cycle] : []),
    ...[...rt.inflight.values()].map((e) => e.rerun ?? e.promise),
    ...rt.actions,
    ...(rt.stats.cycle ? [rt.stats.cycle] : []),
    ...rt.stats.inflight.values(),
    ...(rt.backup.cycle ? [rt.backup.cycle] : []),
  ];
}

/**
 * Waits up to `waitMs` until nothing is pending. Re-checks until the list is empty, because a settling read can
 * still hand over to work that was already queued (a shared re-run, an action's post-mutation refresh). Returns
 * false when the budget ran out with work still running. A restore calls it without `includeRestore` (it would
 * wait for itself); shutdown includes the running restore.
 */
export async function waitForPendingWork(waitMs: number = SHUTDOWN_WAIT_MS, includeRestore = false): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, waitMs);
  });
  // Each promise is awaited once: a settled one that is still listed must not spin this loop on microtasks.
  const seen = new Set<Promise<unknown>>();
  const fresh = () => pendingWork(includeRestore).filter((p) => !seen.has(p));
  try {
    for (let pending = fresh(); pending.length > 0 && !timedOut; pending = fresh()) {
      for (const p of pending) seen.add(p);
      await Promise.race([Promise.allSettled(pending), timeout]);
    }
  } finally {
    clearTimeout(timer);
  }
  return !timedOut;
}

/**
 * SIGTERM (sync.md §1): abort runtime().stop (no new cycle, no new app in the running cycle, no new store read),
 * stop the jobs (sync, housekeeping, usage stats and its catch-up timer, backup), wait up to `waitMs` for the
 * running cycles, in-flight syncs and stats runs, a running backup or restore and running store actions, close the DB.
 */
export async function shutdown(waitMs: number = SHUTDOWN_WAIT_MS): Promise<void> {
  const rt = runtime();
  rt.shuttingDown = true;
  rt.stop.abort();
  stopScheduler();
  rt.backup.job?.stop();
  rt.backup.job = null;
  rt.backup.nextRun = null;
  if (!(await waitForPendingWork(waitMs, true))) {
    log.warn('shutdown wait budget exhausted; closing the database with work still running');
  }
  try {
    rt.db?.$client.close();
    rt.db = null;
  } catch (e) {
    logError(e, 'closing the database failed');
  }
}
