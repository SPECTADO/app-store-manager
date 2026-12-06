import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, backupTarget, products } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { db } from '@/lib/db';
import { runMigrations } from '@/lib/db/migrate';
import type { Actor } from '@/lib/domain/types';
import { env } from '@/lib/env';
import { resetRuntime, runtime } from '@/lib/runtime';
import { runStoreAction } from '@/lib/services/common';
import { insertAdmin } from '@/test/actors';
import { fakeS3 } from '@/test/fake-s3';
import { encodeBackup, manifestFor } from './format';
import {
  createBackup,
  expiredBackups,
  listS3Backups,
  restoreBackup,
  restoreFromS3,
  runScheduledBackup,
  startBackupJob,
  testTarget,
  uploadBackup,
  uploadBackupNow,
} from './service';
import { shutdown } from '@/lib/sync/scheduler';
import { cronNextRun, getTargetView, saveTarget, targetSchema } from './target';

let dir: string;
let admin: Actor;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-backup-'));
  process.env.DATABASE_PATH = path.join(dir, 'store-manager.db');
  resetRuntime();
  runMigrations(db());
  admin = insertAdmin(db(), { email: 'admin@acme.example' });
});

afterEach(() => {
  resetRuntime();
  process.env.DATABASE_PATH = ':memory:';
  fs.rmSync(dir, { recursive: true, force: true });
});

const productNames = () => db().select({ name: products.name }).from(products).all().map((p) => p.name).sort();

describe('createBackup + restoreBackup', () => {
  it('restores the whole DB in place, keeps a safety copy and audits into the restored DB', async () => {
    db().insert(products).values({ name: 'Tickets' }).run();
    const backup = await createBackup(() => Date.UTC(2026, 9, 14, 3));
    expect(backup.fileName).toBe('store-manager-20261014T030000Z.smbak');
    expect(backup.manifest.migrations.count).toBeGreaterThanOrEqual(4);

    db().insert(products).values({ name: 'Later product' }).run();
    expect(productNames()).toEqual(['Later product', 'Tickets']);

    const result = await restoreBackup(admin, backup.bytes, { kind: 'upload', name: backup.fileName }, { now: () => Date.UTC(2026, 9, 14, 9) });
    expect(productNames()).toEqual(['Tickets']);
    expect(result.safetyCopy).toBe('pre-restore-20261014T090000Z.db');

    // the safety copy holds the pre-restore state
    const copy = new Database(path.join(dir, result.safetyCopy), { readonly: true });
    expect((copy.prepare('SELECT count(*) AS n FROM products').get() as { n: number }).n).toBe(2);
    copy.close();

    const audit = db().select().from(auditLog).where(eq(auditLog.action, 'backup.restore')).all();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ outcome: 'ok', userId: admin.id, params: { source: 'upload', safetyCopy: result.safetyCopy } });
    expect(runtime().backup.restoring).toBe(false);
    expect(runtime().stop.signal.aborted).toBe(false);
    expect(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('audits as System (admin email in target) when the restoring admin is not in the backup', async () => {
    const backup = await createBackup();
    const later = insertAdmin(db(), { email: 'new-admin@acme.example' });
    await restoreBackup(later, backup.bytes, { kind: 'upload', name: 'x.smbak' });
    const row = db().select().from(auditLog).where(eq(auditLog.action, 'backup.restore')).get();
    expect(row).toMatchObject({ userId: null, userEmail: 'system (scheduler)' });
    expect(row?.target).toContain('new-admin@acme.example');
  });

  it('refuses another key, a damaged file and a newer schema without touching the DB', async () => {
    db().insert(products).values({ name: 'Keep me' }).run();
    const good = await createBackup();

    const other = Buffer.alloc(32, 1);
    const snapshot = Buffer.from('x');
    const foreign = await encodeBackup(snapshot, manifestFor(snapshot, { masterKey: other, appVersion: '0', createdAt: 0, migrations: { count: 0, lastCreatedAt: null } }), other);
    await expect(restoreBackup(admin, foreign, { kind: 'upload', name: 'f' })).rejects.toThrow(/different master key/);

    const damaged = Buffer.from(good.bytes);
    damaged[damaged.length - 1]! ^= 0xff;
    await expect(restoreBackup(admin, damaged, { kind: 'upload', name: 'd' })).rejects.toThrow(/failed authentication/);

    // a DB from a newer app: one migration this app does not know
    const newerFile = path.join(dir, 'newer.db');
    db().$client.prepare('VACUUM INTO ?').run(newerFile);
    const newer = new Database(newerFile);
    newer.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run('future', Date.UTC(2099, 0, 1));
    newer.close();
    const bytes = fs.readFileSync(newerFile);
    const key = env().STORE_MANAGER_MASTER_KEY;
    const newerBackup = await encodeBackup(bytes, manifestFor(bytes, { masterKey: key, appVersion: '9.0.0', createdAt: 0, migrations: { count: 99, lastCreatedAt: Date.UTC(2099, 0, 1) } }), key);
    await expect(restoreBackup(admin, newerBackup, { kind: 'upload', name: 'n' })).rejects.toThrow(/newer Store Manager/);

    expect(productNames()).toEqual(['Keep me']);
    expect(runtime().backup.restoring).toBe(false);
    expect(runtime().stop.signal.aborted).toBe(false);
    expect(fs.readdirSync(dir).filter((n) => n.startsWith('pre-restore-'))).toEqual([]);
  });

  it('refuses store actions and a second restore while a restore runs', async () => {
    runtime().backup.restoring = true;
    await expect(
      runStoreAction({ actor: admin, storeAppId: 'x', store: 'apple', action: 'apple.tf.build_add', target: 't', check: async () => {}, run: async () => {} }),
    ).rejects.toThrow(GuardError);
    await expect(restoreBackup(admin, (await createBackup()).bytes, { kind: 'upload', name: 'x' })).rejects.toThrow(/already running/);
    runtime().backup.restoring = false;
  });
});

describe('S3 backups', () => {
  const settings = {
    enabled: true,
    endpoint: 'http://minio.local:9000',
    region: 'us-east-1',
    bucket: 'backups',
    prefix: 'sm/',
    forcePathStyle: true,
    accessKeyId: 'AKID',
    secretAccessKey: 'shh-secret',
    cron: '0 3 * * 0',
    keep: 2,
  };

  it('stores the secret encrypted and never shows it', () => {
    saveTarget(admin, settings);
    const row = db().select().from(backupTarget).get();
    expect(row?.secretEnc).toMatch(/^v1:/);
    expect(JSON.stringify(row)).not.toContain('shh-secret');
    const view = getTargetView();
    expect(view).toMatchObject({ configured: true, hasSecret: true, secretKeyMismatch: false, keep: 2 });
    expect(JSON.stringify(view)).not.toContain('shh-secret');
    // an empty secret keeps the stored one
    saveTarget(admin, { ...settings, secretAccessKey: '', keep: 3 });
    expect(db().select().from(backupTarget).get()?.secretEnc).toBe(row?.secretEnc);
    const saves = db().select().from(auditLog).where(eq(auditLog.action, 'backup.target_save')).all();
    expect(saves.map((a) => a.params.keyChanged)).toEqual([true, false]);
    expect(JSON.stringify(saves)).not.toContain('shh-secret');
  });

  it('uploads, keeps the newest N, lists, and restores from S3', async () => {
    saveTarget(admin, settings);
    const s3 = fakeS3();
    s3.objects.set('sm/unrelated.txt', { body: Buffer.from('x'), lastModified: 0 });
    let clock = Date.UTC(2026, 9, 1, 3);
    const now = () => clock;

    db().insert(products).values({ name: 'Week 1' }).run();
    await uploadBackup(admin, 'manual', { fetch: s3.fetch, now });
    clock += 7 * 86_400_000;
    db().insert(products).values({ name: 'Week 2' }).run();
    await uploadBackup(admin, 'manual', { fetch: s3.fetch, now });
    clock += 7 * 86_400_000;
    const third = await uploadBackup(admin, 'manual', { fetch: s3.fetch, now });
    expect(third.deleted).toBe(1);
    expect([...s3.objects.keys()].sort()).toEqual([
      'sm/store-manager-20261008T030000Z.smbak',
      'sm/store-manager-20261015T030000Z.smbak',
      'sm/unrelated.txt',
    ]);
    expect(getTargetView()).toMatchObject({ lastStatus: 'ok', lastObjectKey: 'sm/store-manager-20261015T030000Z.smbak' });

    const list = await listS3Backups({ fetch: s3.fetch });
    expect(list.map((b) => b.name)).toEqual(['store-manager-20261015T030000Z.smbak', 'store-manager-20261008T030000Z.smbak']);

    db().insert(products).values({ name: 'After' }).run();
    await restoreFromS3(admin, 'sm/store-manager-20261008T030000Z.smbak', { fetch: s3.fetch });
    expect(productNames()).toEqual(['Week 1', 'Week 2']);
    // the snapshot was taken before its own pending upload row: nothing comes back as interrupted
    const restoredAudit = db().select().from(auditLog).all();
    expect(restoredAudit.filter((a) => a.outcome !== 'ok')).toEqual([]);
    expect(restoredAudit.filter((a) => a.action === 'backup.upload')).toHaveLength(1);
    await expect(restoreFromS3(admin, 'sm/unrelated.txt', { fetch: s3.fetch })).rejects.toThrow(GuardError);
  });

  it('records a failed upload on the target row and in the audit log', async () => {
    saveTarget(admin, settings);
    const s3 = fakeS3();
    s3.failNext('PUT', 403, 'AccessDenied');
    await expect(uploadBackup(admin, 'manual', { fetch: s3.fetch })).rejects.toThrow(/AccessDenied/);
    expect(getTargetView()).toMatchObject({ lastStatus: 'error' });
    expect(getTargetView().lastError).toContain('AccessDenied');
    const row = db().select().from(auditLog).where(eq(auditLog.action, 'backup.upload')).get();
    expect(row).toMatchObject({ outcome: 'error', errorKind: 'internal' });
  });

  it('test connection puts, lists and deletes a probe', async () => {
    saveTarget(admin, settings);
    const s3 = fakeS3();
    await testTarget(admin, { fetch: s3.fetch });
    expect(s3.requests.map((r) => r.method)).toEqual(['PUT', 'GET', 'DELETE']);
    expect(s3.objects.size).toBe(0);
  });

  it('schedules only an enabled, configured target; the scheduled run is System and skips while one runs', async () => {
    startBackupJob();
    expect(runtime().backup.job).toBeNull();
    saveTarget(admin, settings);
    startBackupJob();
    expect(runtime().backup.job).not.toBeNull();
    expect(runtime().backup.nextRun).toBeGreaterThan(Date.now());
    saveTarget(admin, { ...settings, enabled: false, secretAccessKey: '' });
    startBackupJob();
    expect(runtime().backup.job).toBeNull();

    const s3 = fakeS3();
    const first = runScheduledBackup({ fetch: s3.fetch });
    expect(await runScheduledBackup({ fetch: s3.fetch })).toBeNull();
    expect(await first).not.toBeNull();
    const row = db().select().from(auditLog).where(eq(auditLog.action, 'backup.upload')).get();
    expect(row).toMatchObject({ outcome: 'ok', userEmail: 'system (scheduler)', params: { trigger: 'schedule' } });
  });
});

describe('restore while other work runs (review fixes)', () => {
  /** a fake running store action that the restore's drain waits for */
  function hold() {
    let release!: () => void;
    const p = new Promise<void>((r) => (release = r));
    runtime().actions.add(p);
    void p.then(() => runtime().actions.delete(p));
    return release;
  }

  it('refuses writes to the old DB during the drain instead of losing them, then restores', async () => {
    const backup = await createBackup();
    const release = hold();
    const restoring = restoreBackup(admin, backup.bytes, { kind: 'upload', name: 'x' });
    // wait for the pause (validation first takes a variable time under load), not a fixed 20 ms
    await vi.waitFor(() => expect(db().$client.pragma('query_only', { simple: true })).toBe(1));
    expect(() => db().insert(products).values({ name: 'During drain' }).run()).toThrow(/readonly/);
    await expect(uploadBackupNow(admin)).rejects.toThrow(/restore is running/);
    release();
    await restoring;
    db().insert(products).values({ name: 'After' }).run();
    expect(productNames()).toEqual(['After']);
  });

  it('a refused restore (drain timeout) makes the old DB writable again', async () => {
    const release = hold();
    await expect(restoreBackup(admin, (await createBackup()).bytes, { kind: 'upload', name: 'x' }, { waitMs: 20 })).rejects.toThrow(/did not finish in time/);
    release();
    db().insert(products).values({ name: 'Still writable' }).run();
    expect(productNames()).toEqual(['Still writable']);
    expect(runtime().stop.signal.aborted).toBe(false);
  });

  it('a shutdown during the drain waits for the restore, which then gives up and does not restart the jobs', async () => {
    saveTarget(admin, { enabled: true, endpoint: '', region: 'us-east-1', bucket: 'backups', prefix: '', forcePathStyle: false, accessKeyId: 'A', secretAccessKey: 'S', cron: '0 3 * * 0', keep: 8 });
    const release = hold();
    const restoring = restoreBackup(admin, (await createBackup()).bytes, { kind: 'upload', name: 'x' }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 20));
    const stopping = shutdown(5_000);
    release();
    await stopping;
    expect(await restoring).toBeInstanceOf(GuardError);
    expect(runtime().stop.signal.aborted).toBe(true);
    expect(runtime().backup.job).toBeNull();
    expect(runtime().scheduler.job).toBeNull();
    expect(runtime().db).toBeNull();
  });
});

describe('cron validation', () => {
  it('accepts only patterns croner can schedule and that fire', () => {
    expect(cronNextRun('0 3 * * 0', new Date(Date.UTC(2026, 9, 14)))).toBe(Date.UTC(2026, 9, 18, 3));
    expect(cronNextRun('0 25 * * *')).toBeNull();
    expect(cronNextRun('0 3 31 2 *')).toBeNull();
    const base = { enabled: true, endpoint: '', region: 'us-east-1', bucket: 'backups', prefix: '', forcePathStyle: false, accessKeyId: 'A', secretAccessKey: 'S', keep: 8 };
    expect(targetSchema.safeParse({ ...base, cron: '0 25 * * *' }).success).toBe(false);
    expect(targetSchema.safeParse({ ...base, cron: '0 3 * * 0' }).success).toBe(true);
  });

  it('a bad stored cron never throws from startBackupJob (boot, restore)', () => {
    saveTarget(admin, { enabled: true, endpoint: '', region: 'us-east-1', bucket: 'backups', prefix: '', forcePathStyle: false, accessKeyId: 'A', secretAccessKey: 'S', cron: '0 3 * * 0', keep: 8 });
    for (const cron of ['0 25 * * *', '0 3 31 2 *']) {
      db().update(backupTarget).set({ cron }).run();
      expect(() => startBackupJob()).not.toThrow();
      expect(runtime().backup.job).toBeNull();
    }
  });
});

describe('expiredBackups', () => {
  it('keeps the newest N of our own objects, never other keys, and always at least one', () => {
    const o = (key: string) => ({ key, size: 1, lastModified: 0 });
    const objects = [
      o('p/store-manager-20261001T030000Z.smbak'),
      o('p/store-manager-20261015T030000Z.smbak'),
      o('p/store-manager-20261008T030000Z.smbak'),
      o('p/notes.txt'),
      o('p/sub/store-manager-20260101T030000Z.smbak'),
    ];
    expect(expiredBackups(objects, 'p/', 2).map((x) => x.key)).toEqual(['p/store-manager-20261001T030000Z.smbak']);
    expect(expiredBackups(objects, 'p/', 0).map((x) => x.key)).toHaveLength(2);
  });
});
