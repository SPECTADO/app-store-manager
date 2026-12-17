import fs from 'node:fs';
import path from 'node:path';
import { db } from '@/lib/db';
import type { AppDb } from '@/lib/db';
import { migrationsFolder, pendingMigrationCount, runMigrations } from '@/lib/db/migrate';
import { env } from '@/lib/env';
import { log } from '@/lib/log';
import { bootstrapAdmin } from '@/lib/auth/bootstrap';
import { startBackupJob } from '@/lib/backup/service';
import { sweepInterrupted } from '@/lib/audit/audit';
import { reclassifyAll } from '@/lib/sync/reclassify-all';
import { shutdown, startScheduler } from '@/lib/sync/scheduler';

/** boot() order (ARCHITECTURE.md §7): env, db, backup-if-pending, migrate, reclassify, audit sweep, bootstrap, scheduler, backup job. */

const BACKUP_KEEP = 3;
const BACKUP_PATTERN = /^backup-\d{8}T\d{6}Z\.db$/;

function hasMigrationHistory(database: AppDb): boolean {
  return (
    database.$client.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get() !==
    undefined
  );
}

/**
 * Upgrade safety (db-schema.md §5): when migrations are pending on an existing database, copy it with
 * `VACUUM INTO <dir of DATABASE_PATH>/backup-<ts>.db` first and keep the newest 3. A fresh database (no migration
 * history yet) and ':memory:' need no backup. Returns the backup path, or null.
 */
export function backupIfPending(
  database: AppDb = db(),
  opts: { file?: string; folder?: string; now?: () => number } = {},
): string | null {
  const file = opts.file ?? env().DATABASE_PATH;
  if (file === ':memory:' || !hasMigrationHistory(database)) return null;
  if (pendingMigrationCount(database, opts.folder ?? migrationsFolder()) === 0) return null;
  const dir = path.dirname(path.resolve(file));
  const stamp = new Date((opts.now ?? Date.now)()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const target = path.join(dir, `backup-${stamp}.db`);
  if (fs.existsSync(target)) fs.rmSync(target);
  database.$client.prepare('VACUUM INTO ?').run(target);
  const old = fs
    .readdirSync(dir)
    .filter((n) => BACKUP_PATTERN.test(n))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, -BACKUP_KEEP);
  for (const name of old) fs.rmSync(path.join(dir, name), { force: true });
  log.info('database backed up before migrating', { file: path.basename(target) });
  return target;
}

export async function boot(): Promise<void> {
  const e = env(); // 1. fails fast with the names of the invalid variables
  const database = db(); // 2.
  backupIfPending(database); // 3.
  runMigrations(database); // 4.
  reclassifyAll(); // 5.
  const swept = sweepInterrupted(); // 6.
  if (swept > 0) log.warn('audit rows from a previous process marked interrupted', { count: swept });
  await bootstrapAdmin(); // 7.
  if (e.NODE_ENV === 'production' && !e.TRUST_PROXY) {
    log.warn('TRUST_PROXY is off: login throttling is per email only');
  }
  if (e.SYNC_ENABLED) startScheduler(); // 8.
  else log.info('scheduler disabled (SYNC_ENABLED=false)');
  startBackupJob(); // 9. scheduled S3 backup, when the target is enabled (docs/design/backup.md §4)
  installProcessSignalHandlers();
  log.info('store manager booted', { mode: e.STORE_MODE });
}

type SignalHost = { __smSignals?: boolean };

/** The part of `process` the signal handlers use (tests pass an EventEmitter). */
export interface SignalTarget {
  once(signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void): unknown;
  listenerCount(signal: NodeJS.Signals): number;
  exit(code: number): void;
}

/**
 * SIGTERM/SIGINT (sync.md §1): shutdown(), then exit only when no other listener is registered. In production
 * Next's start-server registers its own `cleanup` listener first; it drains the HTTP server and exits (143/130),
 * so it owns the exit. The handlers are `once` listeners, which Node removes BEFORE calling them, so inside the
 * handler listenerCount() counts only the OTHER listeners: 0 means ours was the only one.
 */
export function installSignalHandlers(target: SignalTarget = process): void {
  const handler = (signal: NodeJS.Signals) => {
    log.info('shutting down', { signal });
    void shutdown().then(() => {
      if (target.listenerCount(signal) === 0) target.exit(0);
    });
  };
  target.once('SIGTERM', handler);
  target.once('SIGINT', handler);
}

function installProcessSignalHandlers(): void {
  const g = globalThis as SignalHost;
  if (g.__smSignals) return;
  g.__smSignals = true;
  installSignalHandlers(process);
}
