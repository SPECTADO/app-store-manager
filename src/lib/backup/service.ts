import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Cron } from 'croner';
import { eq } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { users } from '@/db/schema';
import pkg from '../../../package.json';
import { GuardError } from '@/lib/actions/result';
import { SYSTEM_ACTOR, recordAudit, sweepInterrupted, withAudit } from '@/lib/audit/audit';
import { closeDb, db, type AppDb } from '@/lib/db';
import { migrationsFolder, runMigrations } from '@/lib/db/migrate';
import type { Actor, SystemActor } from '@/lib/domain/types';
import { env } from '@/lib/env';
import { log, logError } from '@/lib/log';
import { runtime } from '@/lib/runtime';
import type { FetchLike } from '@/lib/stores/http';
import { reclassifyAll } from '@/lib/sync/reclassify-all';
import { startScheduler, stopScheduler, waitForPendingWork } from '@/lib/sync/scheduler';
import {
  BACKUP_NAME_PATTERN,
  BackupFormatError,
  backupFileName,
  decodeBackup,
  encodeBackup,
  manifestFor,
  readManifest,
  utcStamp,
  type BackupManifest,
} from './format';
import { S3Error, type S3Object } from './s3';
import { TargetError, recordRun, resolveTarget, scheduleOf } from './target';

/**
 * Backup and restore (docs/design/backup.md, ADR-0022). A backup is a `VACUUM INTO` snapshot of the whole DB,
 * encrypted into a `.smbak` file (format.ts). A restore validates everything first, then pauses the jobs, waits
 * for in-flight work, keeps a `pre-restore-<ts>.db` safety copy, swaps the file and runs the boot steps again
 * (migrate, reclassify, audit sweep). Everything process-wide lives on runtime().backup.
 */

const SAFETY_KEEP = 3;
const SAFETY_PATTERN = /^pre-restore-\d{8}T\d{6}Z\.db$/;
const RESTORE_WAIT_MS = 30_000;
const REQUIRED_TABLES = ['users', 'store_accounts', 'products', 'audit_log', '__drizzle_migrations'];

export interface BackupOptions {
  /** S3 transport (tests) */
  fetch?: FetchLike;
  now?: () => number;
}


/** Where temp files go: next to the DB (same volume, so the restore swap is a rename), or the OS temp dir. */
function workDir(): string {
  const file = env().DATABASE_PATH;
  return file === ':memory:' ? os.tmpdir() : path.dirname(path.resolve(file));
}

function tempPath(label: string): string {
  return path.join(workDir(), `.${label}-${randomUUID()}.tmp`);
}

function migrationLevel(sqlite: Database.Database): BackupManifest['migrations'] {
  const row = sqlite.prepare('SELECT count(*) AS n, max(created_at) AS last FROM __drizzle_migrations').get() as {
    n: number;
    last: number | string | null;
  };
  return { count: row.n, lastCreatedAt: row.last === null ? null : Number(row.last) };
}

/** A consistent copy of the live DB as bytes (VACUUM INTO a temp file, read, delete). */
export function snapshotDatabase(database: AppDb = db()): Buffer {
  const tmp = tempPath('snapshot');
  try {
    database.$client.prepare('VACUUM INTO ?').run(tmp);
    return fs.readFileSync(tmp);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export interface CreatedBackup {
  fileName: string;
  bytes: Buffer;
  manifest: BackupManifest;
}

/** Snapshot (synchronous, consistent) → gzip + encrypt (async, off the event loop). */
export async function createBackup(now: () => number = Date.now): Promise<CreatedBackup> {
  const at = now();
  const database = db();
  const migrations = migrationLevel(database.$client);
  const dbFile = snapshotDatabase(database);
  const masterKey = env().STORE_MANAGER_MASTER_KEY;
  const manifest = manifestFor(dbFile, { masterKey, appVersion: pkg.version, createdAt: at, migrations });
  return { fileName: backupFileName(at), bytes: await encodeBackup(dbFile, manifest, masterKey), manifest };
}

/** "Download backup": audited `backup.download`. */
export async function downloadBackup(actor: Actor, now: () => number = Date.now): Promise<CreatedBackup> {
  refuseWhileRestoring();
  const backup = await createBackup(now);
  recordAudit(
    { actor, action: 'backup.download', target: `Backup · ${backup.fileName}`, params: { file: backup.fileName, bytes: backup.bytes.length } },
    { outcome: 'ok' },
    now,
  );
  return backup;
}

interface ValidatedBackup {
  manifest: BackupManifest;
  /** the decrypted SQLite file, already written next to the live DB */
  file: string;
}

/**
 * Every check that can refuse a restore, before anything is touched: format, key, tag, checksum, SQLite
 * integrity, the expected tables, and a migration level that this app knows. Throws GuardError with the reason.
 */
export async function validateBackup(bytes: Buffer): Promise<ValidatedBackup> {
  let manifest: BackupManifest;
  let dbFile: Buffer;
  try {
    ({ manifest, dbFile } = await decodeBackup(bytes, env().STORE_MANAGER_MASTER_KEY));
  } catch (e) {
    if (e instanceof BackupFormatError) throw new GuardError(e.message);
    throw e;
  }
  const file = tempPath('restore');
  fs.writeFileSync(file, dbFile, { mode: 0o600 });
  try {
    const sqlite = new Database(file, { fileMustExist: true });
    try {
      const integrity = sqlite.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') throw new GuardError('The database in this backup is damaged (integrity check failed)');
      const tables = new Set(
        (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name),
      );
      const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
      if (missing.length) throw new GuardError(`This backup is not a Store Manager database (missing ${missing.join(', ')})`);
      const level = migrationLevel(sqlite);
      const known = Math.max(0, ...readMigrationFiles({ migrationsFolder: migrationsFolder() }).map((m) => m.folderMillis));
      if (level.lastCreatedAt !== null && level.lastCreatedAt > known) {
        throw new GuardError(
          `This backup comes from a newer Store Manager (${manifest.appVersion}, ${level.count} migrations). Update the app first.`,
        );
      }
    } finally {
      sqlite.close();
    }
    return { manifest, file };
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
}

/** `VACUUM INTO pre-restore-<ts>.db` next to the DB; keeps the newest 3. Returns the file name. */
function safetyCopy(database: AppDb, at: number): string {
  const dir = workDir();
  const name = `pre-restore-${utcStamp(at)}.db`;
  const target = path.join(dir, name);
  fs.rmSync(target, { force: true });
  database.$client.prepare('VACUUM INTO ?').run(target);
  const old = fs
    .readdirSync(dir)
    .filter((n) => SAFETY_PATTERN.test(n))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, -SAFETY_KEEP);
  for (const n of old) fs.rmSync(path.join(dir, n), { force: true });
  return name;
}

/** Closes the handle, replaces the DB file (dropping the old WAL) and reopens it. Synchronous. */
function swapIn(source: string, file: string): AppDb {
  closeDb();
  for (const suffix of ['-wal', '-shm']) fs.rmSync(`${file}${suffix}`, { force: true });
  fs.renameSync(source, file);
  return db();
}

export interface RestoreSource {
  kind: 'upload' | 's3';
  /** the uploaded file name or the S3 object key */
  name: string;
}

export interface RestoreResult {
  manifest: BackupManifest;
  safetyCopy: string;
}

export const RESTORE_RUNNING = 'A database restore is running. Try again in a minute.';

function refuseWhileRestoring(): void {
  if (runtime().backup.restoring) throw new GuardError(RESTORE_RUNNING);
}

/** Registers manual backup work on runtime().actions, so a restore and shutdown wait for it. */
function tracked<T>(work: () => Promise<T>): Promise<T> {
  if (runtime().backup.restoring) return Promise.reject(new GuardError(RESTORE_RUNNING));
  const actions = runtime().actions;
  const running = work();
  actions.add(running);
  const remove = () => {
    actions.delete(running);
  };
  running.then(remove, remove);
  return running;
}

/** Restarts what boot() starts, on the (new) DB. Not during a shutdown. */
function resumeJobs(): void {
  const rt = runtime();
  if (rt.shuttingDown) return;
  rt.stop = new AbortController();
  rt.adapterCache.clear();
  if (env().SYNC_ENABLED) startScheduler();
  startBackupJob();
}

/**
 * Replaces the whole database with the backup (all or nothing). The restoring admin's row may not exist in the
 * backup; then the audit row (written into the restored DB) is the System actor with the admin's email in `target`.
 */
export function restoreBackup(
  actor: Actor,
  bytes: Buffer,
  source: RestoreSource,
  opts: { now?: () => number; waitMs?: number } = {},
): Promise<RestoreResult> {
  const rt = runtime();
  if (env().DATABASE_PATH === ':memory:') return Promise.reject(new GuardError('Restore needs a database file (DATABASE_PATH)'));
  if (rt.backup.restoring) return Promise.reject(new GuardError('A restore is already running'));
  if (rt.shuttingDown) return Promise.reject(new GuardError('The server is shutting down'));
  rt.backup.restoring = true;
  // shutdown() waits for a running restore (it is not part of the work the restore itself drains)
  const running = restoreBody(actor, bytes, source, opts).finally(() => {
    if (rt.backup.restore === running) rt.backup.restore = null;
    rt.backup.restoring = false;
  });
  rt.backup.restore = running;
  return running;
}

async function restoreBody(
  actor: Actor,
  bytes: Buffer,
  source: RestoreSource,
  opts: { now?: () => number; waitMs?: number },
): Promise<RestoreResult> {
  const now = opts.now ?? Date.now;
  const rt = runtime();
  const file = env().DATABASE_PATH;
  let validated: ValidatedBackup | undefined;
  let paused = false;
  try {
    validated = await validateBackup(bytes);
    // Pause: no new cycle, store read or action; writes to the old DB are refused (query_only) instead of being
    // accepted and then lost in the swap; then wait for the running work.
    paused = true;
    rt.stop.abort();
    stopScheduler();
    stopBackupJob();
    db().$client.pragma('query_only = ON');
    const drained = await waitForPendingWork(opts.waitMs ?? RESTORE_WAIT_MS);
    if (rt.shuttingDown) throw new GuardError('The server is shutting down. Nothing was changed.');
    if (!drained) throw new GuardError('Background work did not finish in time. Nothing was changed; try again.');
    // Synchronous from here on: no other request can open the DB between close and reopen.
    const at = now();
    db().$client.pragma('query_only = OFF'); // VACUUM INTO counts as a write
    const copy = safetyCopy(db(), at);
    let database: AppDb;
    try {
      database = swapIn(validated.file, file);
      runMigrations(database);
      reclassifyAll(now);
      sweepInterrupted(now);
    } catch (e) {
      // Put the pre-restore state back; the safety copy stays on disk either way.
      logError(e, 'restore failed after the swap; rolling back to the safety copy');
      fs.copyFileSync(path.join(workDir(), copy), validated.file);
      swapIn(validated.file, file);
      throw e;
    }
    const known = database.select({ id: users.id }).from(users).where(eq(users.id, actor.id)).get();
    const m = validated.manifest;
    const from = `Database restored from ${source.kind === 's3' ? 'S3' : 'file'} · ${source.name}`;
    recordAudit(
      {
        actor: known ? actor : SYSTEM_ACTOR,
        action: 'backup.restore',
        target: known ? from : `${from} · by ${actor.email} (not a user in the backup)`,
        params: {
          source: source.kind,
          ...(source.kind === 's3' ? { key: source.name } : { file: source.name }),
          createdAt: m.createdAt,
          appVersion: m.appVersion,
          migrations: m.migrations.count,
          safetyCopy: copy,
        },
      },
      { outcome: 'ok' },
      now,
    );
    log.info('database restored', { source: source.kind, createdAt: m.createdAt, safetyCopy: copy });
    return { manifest: m, safetyCopy: copy };
  } finally {
    if (validated) fs.rmSync(validated.file, { force: true });
    if (paused) {
      try {
        if (rt.db) rt.db.$client.pragma('query_only = OFF'); // the old handle, when the restore was refused
      } catch {
        // closed by shutdown
      }
      resumeJobs();
    }
  }
}

// ── S3 ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface S3Backup {
  key: string;
  /** the key without the prefix */
  name: string;
  size: number;
  lastModified: number;
}

/** Retention: our own backup objects (by name pattern) beyond the newest `keep`, oldest first. Pure. */
export function expiredBackups(objects: S3Object[], prefix: string, keep: number): S3Object[] {
  const ours = objects
    .filter((o) => o.key.startsWith(prefix) && BACKUP_NAME_PATTERN.test(o.key.slice(prefix.length)))
    .sort((a, b) => (a.key < b.key ? 1 : -1));
  return ours.slice(Math.max(1, keep)).reverse();
}

function s3Message(e: unknown): string {
  if (e instanceof S3Error || e instanceof TargetError) return e.message;
  return e instanceof Error ? e.message : 'Unexpected error';
}

/** Our backups under the prefix, newest first (on-demand read for the page). */
export async function listS3Backups(opts: BackupOptions = {}): Promise<S3Backup[]> {
  const t = resolveTarget(opts);
  const objects = await t.client.list(t.prefix);
  return objects
    .filter((o) => BACKUP_NAME_PATTERN.test(o.key.slice(t.prefix.length)))
    .sort((a, b) => (a.key < b.key ? 1 : -1))
    .map((o) => ({ key: o.key, name: o.key.slice(t.prefix.length), size: o.size, lastModified: o.lastModified }));
}

export interface UploadResult {
  key: string;
  bytes: number;
  deleted: number;
}

/**
 * Snapshot → encrypt, then PutObject → retention inside `withAudit('backup.upload')` (System for the schedule). The
 * outcome is also stored on the target row. A failed retention delete does not fail the backup (logged).
 */
export async function uploadBackup(
  actor: Actor | SystemActor,
  trigger: 'manual' | 'schedule',
  opts: BackupOptions = {},
): Promise<UploadResult> {
  refuseWhileRestoring();
  const now = opts.now ?? Date.now;
  const started = now();
  let target;
  try {
    target = resolveTarget(opts);
  } catch (e) {
    recordRun({ at: started, ok: false, error: s3Message(e), durationMs: 0 });
    throw e;
  }
  const t = target;
  // Snapshot BEFORE the pending audit row: otherwise the backup holds its own pending row, which the boot steps of
  // a later restore would mark `interrupted`.
  let backup: CreatedBackup;
  try {
    backup = await createBackup(now);
  } catch (e) {
    recordRun({ at: started, ok: false, error: s3Message(e), durationMs: now() - started });
    throw e;
  }
  try {
    const result = await withAudit(
      { actor, action: 'backup.upload', target: `Backup to S3 · ${t.bucket}/${t.prefix}`, params: { trigger } },
      async (onProgress) => {
        const key = `${t.prefix}${backup.fileName}`;
        await t.client.put(key, backup.bytes);
        await onProgress({ key, bytes: backup.bytes.length });
        let deleted = 0;
        try {
          for (const o of expiredBackups(await t.client.list(t.prefix), t.prefix, t.keep)) {
            await t.client.delete(o.key);
            deleted += 1;
          }
        } catch (e) {
          logError(e, 'backup retention cleanup failed');
        }
        return { key, bytes: backup.bytes.length, deleted };
      },
      now,
    );
    recordRun({ at: started, ok: true, key: result.key, bytes: result.bytes, durationMs: now() - started });
    log.info('backup uploaded', { trigger, bytes: result.bytes, deleted: result.deleted });
    return result;
  } catch (e) {
    recordRun({ at: started, ok: false, error: s3Message(e), durationMs: now() - started });
    throw e;
  }
}

/** "Back up to S3 now" (tracked like a store action: a restore and shutdown wait for it). */
export function uploadBackupNow(actor: Actor, opts: BackupOptions = {}): Promise<UploadResult> {
  return tracked(() => uploadBackup(actor, 'manual', opts));
}

/** Downloads one of our objects and restores it. */
export async function restoreFromS3(actor: Actor, key: string, opts: BackupOptions & { waitMs?: number } = {}): Promise<RestoreResult> {
  const t = resolveTarget(opts);
  if (!key.startsWith(t.prefix) || !BACKUP_NAME_PATTERN.test(key.slice(t.prefix.length))) {
    throw new GuardError('Not a backup object of this target');
  }
  const bytes = await t.client.get(key);
  return restoreBackup(actor, bytes, { kind: 's3', name: key }, opts);
}

/** "Test connection": PutObject + ListObjectsV2 + DeleteObject of a probe under the prefix. Audited. */
export function testTarget(actor: Actor, opts: BackupOptions = {}): Promise<void> {
  return tracked(() => testTargetBody(actor, opts));
}

async function testTargetBody(actor: Actor, opts: BackupOptions): Promise<void> {
  const t = resolveTarget(opts);
  await withAudit(
    { actor, action: 'backup.target_test', target: `Backup target · ${t.bucket}/${t.prefix}`, params: { bucket: t.bucket, prefix: t.prefix } },
    async () => {
      const key = `${t.prefix}.store-manager-probe-${randomUUID()}`;
      await t.client.put(key, Buffer.from('store-manager connection test'), 'text/plain');
      await t.client.list(t.prefix);
      await t.client.delete(key);
    },
    opts.now,
  );
}

/** For the manifest preview of an uploaded file (no key needed). */
export function peekManifest(bytes: Buffer): BackupManifest {
  try {
    return readManifest(bytes).manifest;
  } catch (e) {
    if (e instanceof BackupFormatError) throw new GuardError(e.message);
    throw e;
  }
}

// ── scheduled job ───────────────────────────────────────────────────────────────────────────────────────────

/** Runs one S3 backup unless one is running or a restore is; the promise sits on runtime().backup.cycle. */
export function runScheduledBackup(opts: BackupOptions = {}): Promise<UploadResult | null> {
  const b = runtime().backup;
  if (b.cycle || b.restoring || runtime().stop.signal.aborted) return Promise.resolve(null);
  const cycle = uploadBackup(SYSTEM_ACTOR, 'schedule', opts)
    .catch((e: unknown) => {
      logError(e, 'scheduled backup failed');
      return null;
    })
    .finally(() => {
      if (runtime().backup.cycle === cycle) runtime().backup.cycle = null;
      runtime().backup.nextRun = runtime().backup.job?.nextRun()?.getTime() ?? null;
    });
  b.cycle = cycle;
  return cycle;
}

/** (Re)creates the cron job from the stored target; no job when disabled or not configured. */
export function startBackupJob(opts: { run?: () => Promise<unknown> } = {}): void {
  stopBackupJob();
  let schedule: { cron: string } | null;
  try {
    schedule = scheduleOf();
  } catch (e) {
    logError(e, 'reading the backup target failed');
    return;
  }
  if (!schedule) return;
  const b = runtime().backup;
  const run = opts.run ?? (() => runScheduledBackup());
  let job: Cron;
  try {
    job = new Cron(
      schedule.cron,
      { protect: true, timezone: 'UTC', unref: true, catch: (e) => logError(e, 'backup job failed') },
      async () => {
        await run();
      },
    );
  } catch (e) {
    // The form validates the pattern; a bad stored one (e.g. from an older backup) must never break boot or restore.
    logError(e, 'backup job not started: invalid cron');
    return;
  }
  const next = job.nextRun()?.getTime() ?? null;
  if (next === null) {
    job.stop();
    log.warn('backup job not started: the cron never fires', { cron: schedule.cron });
    return;
  }
  b.job = job;
  b.nextRun = next;
  log.info('backup job started', { cron: schedule.cron });
}

export function stopBackupJob(): void {
  const b = runtime().backup;
  b.job?.stop();
  b.job = null;
  b.nextRun = null;
}
