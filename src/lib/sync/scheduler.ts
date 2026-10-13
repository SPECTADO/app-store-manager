import { Cron } from 'croner';
import { lt, or } from 'drizzle-orm';
import { invites, sessions } from '@/db/schema';
import { db } from '@/lib/db';
import { env } from '@/lib/env';
import { log, logError } from '@/lib/log';
import { runtime } from '@/lib/runtime';
import { runCycle } from '@/lib/sync/run-all';

/**
 * Scheduler (sync.md §1). Both cron jobs and the first-cycle timer live on runtime(), because instrumentation.ts is
 * bundled separately from route code. `protect` stops croner from starting a cycle while the previous one runs.
 */

export const FIRST_CYCLE_DELAY_MS = 15_000;
export const HOUSEKEEPING_PATTERN = '15 3 * * *';
const INVITE_RETENTION_MS = 7 * 86_400_000;
const SHUTDOWN_WAIT_MS = 10_000;

export interface SchedulerOptions {
  /** the cycle body; tests inject a controllable one */
  run?: () => Promise<unknown>;
  intervalMinutes?: number;
  firstCycleDelayMs?: number;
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
}

export interface HousekeepingResult {
  sessions: number;
  invites: number;
}

/** Daily job (db-schema.md §5): expired sessions, invites expired more than 7 days ago, WAL checkpoint. */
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
  };
  try {
    db().$client.pragma('wal_checkpoint(TRUNCATE)');
  } catch (e) {
    logError(e, 'wal checkpoint failed');
  }
  log.info('housekeeping done', { ...result });
  return result;
}

/** Everything shutdown() waits for: the running cycle, in-flight refreshApp reads and running store actions. */
function pendingWork(): Promise<unknown>[] {
  const rt = runtime();
  return [
    ...(rt.scheduler.cycle ? [rt.scheduler.cycle] : []),
    ...[...rt.inflight.values()].map((e) => e.rerun ?? e.promise),
    ...rt.actions,
  ];
}

/**
 * SIGTERM (sync.md §1): abort runtime().stop (no new cycle, no new app in the running cycle, no new store read),
 * stop the jobs, wait up to `waitMs` for the running cycle, in-flight syncs and running store actions, close the DB.
 * The wait re-checks until nothing is pending, because a settling read can still hand over to work that was
 * already queued (a shared re-run, an action's post-mutation refresh).
 */
export async function shutdown(waitMs: number = SHUTDOWN_WAIT_MS): Promise<void> {
  const rt = runtime();
  rt.stop.abort();
  stopScheduler();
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
  const fresh = () => pendingWork().filter((p) => !seen.has(p));
  try {
    for (let pending = fresh(); pending.length > 0 && !timedOut; pending = fresh()) {
      for (const p of pending) seen.add(p);
      await Promise.race([Promise.allSettled(pending), timeout]);
    }
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) log.warn('shutdown wait budget exhausted; closing the database with work still running');
  try {
    rt.db?.$client.close();
    rt.db = null;
  } catch (e) {
    logError(e, 'closing the database failed');
  }
}
