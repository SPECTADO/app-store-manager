import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, users } from '@/db/schema';
import { openDatabase } from '@/lib/db';
import { resetRuntime, runtime } from '@/lib/runtime';
import { createTestDb } from '@/test/db';

const order: string[] = [];
vi.mock('@/lib/db/migrate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/migrate')>();
  return {
    ...actual,
    runMigrations: vi.fn((...args: Parameters<typeof actual.runMigrations>) => {
      order.push('migrate');
      return actual.runMigrations(...args);
    }),
  };
});
vi.mock('@/lib/sync/reclassify-all', () => ({
  reclassifyAll: vi.fn(() => {
    order.push('reclassify');
    return { rewritten: 0, failed: 0 };
  }),
}));
vi.mock('@/lib/audit/audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audit/audit')>();
  return {
    ...actual,
    sweepInterrupted: vi.fn((...args: Parameters<typeof actual.sweepInterrupted>) => {
      order.push('sweep');
      return actual.sweepInterrupted(...args);
    }),
  };
});
vi.mock('@/lib/auth/bootstrap', () => ({
  bootstrapAdmin: vi.fn(async () => {
    order.push('bootstrap');
    return 'not_configured';
  }),
}));
vi.mock('@/lib/sync/scheduler', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sync/scheduler')>();
  return {
    ...actual,
    startScheduler: vi.fn(() => {
      order.push('scheduler');
    }),
  };
});

import { backupIfPending, boot, installSignalHandlers } from './boot';

const original = { ...process.env };
let tmp: string;

beforeEach(() => {
  order.length = 0;
  // the SIGTERM handler is process-wide: never install it from tests
  (globalThis as { __smSignals?: boolean }).__smSignals = true;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-boot-'));
});

afterEach(() => {
  process.env = { ...original };
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe('boot', () => {
  it('runs the steps in order: migrate, reclassify, audit sweep, bootstrap, scheduler', async () => {
    resetRuntime();
    process.env.SYNC_ENABLED = 'true';
    await boot();
    expect(order).toEqual(['migrate', 'reclassify', 'sweep', 'bootstrap', 'scheduler']);
    expect(runtime().db).not.toBeNull();
  });

  it('does not start the scheduler when SYNC_ENABLED=false', async () => {
    resetRuntime();
    process.env.SYNC_ENABLED = 'false';
    await boot();
    expect(order).toEqual(['migrate', 'reclassify', 'sweep', 'bootstrap']);
  });

  it('fails fast on an invalid environment, before touching the database', async () => {
    resetRuntime();
    process.env.STORE_MANAGER_MASTER_KEY = 'short';
    await expect(boot()).rejects.toThrow(/STORE_MANAGER_MASTER_KEY/);
    expect(order).toEqual([]);
    expect(runtime().db).toBeNull();
  });

  it('turns pending audit rows of a previous process into interrupted', async () => {
    const file = path.join(tmp, 'sm.db');
    process.env.DATABASE_PATH = file;
    resetRuntime();
    process.env.SYNC_ENABLED = 'false';
    await boot();
    const db = runtime().db;
    expect(db).not.toBeNull();
    db?.insert(users).values({ email: 'a@acme.example', role: 'admin', status: 'active' }).run();
    db?.insert(auditLog)
      .values({ at: new Date(), userEmail: 'a@acme.example', action: 'apple.release.release', target: 't', outcome: 'pending' })
      .run();
    resetRuntime(); // simulate a restart
    await boot();
    const row = runtime().db?.select().from(auditLog).get();
    expect(row).toMatchObject({ outcome: 'error', errorKind: 'interrupted' });
  });
});

describe('backupIfPending', () => {
  const stamp = (n: number) => () => Date.parse('2026-10-12T10:00:00Z') + n * 1000;

  /** A file DB that looks like an older install: migration history exists but is behind the folder. */
  function oldInstall(): { file: string; database: ReturnType<typeof openDatabase> } {
    const file = path.join(tmp, 'store-manager.db');
    const database = openDatabase(file);
    database.$client.exec(
      'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at NUMERIC); INSERT INTO __drizzle_migrations (hash, created_at) VALUES (\'x\', 1);',
    );
    database.$client.exec('CREATE TABLE marker (v TEXT); INSERT INTO marker VALUES (\'kept\');');
    return { file, database };
  }

  it('copies the database next to it when migrations are pending', () => {
    const { file, database } = oldInstall();
    const target = backupIfPending(database, { file, now: stamp(0) });
    expect(target).toBe(path.join(tmp, 'backup-20261012T100000Z.db'));
    const copy = openDatabase(target ?? '');
    expect(copy.$client.prepare('SELECT v FROM marker').get()).toEqual({ v: 'kept' });
    copy.$client.close();
    database.$client.close();
  });

  it('keeps only the newest 3 backups', () => {
    const { file, database } = oldInstall();
    for (let i = 0; i < 5; i += 1) backupIfPending(database, { file, now: stamp(i) });
    const names = fs.readdirSync(tmp).filter((n) => n.startsWith('backup-')).sort();
    expect(names).toEqual(['backup-20261012T100002Z.db', 'backup-20261012T100003Z.db', 'backup-20261012T100004Z.db']);
    database.$client.close();
  });

  it('does nothing for a fresh database, an up-to-date one, or :memory:', () => {
    const file = path.join(tmp, 'fresh.db');
    const fresh = openDatabase(file);
    expect(backupIfPending(fresh, { file })).toBeNull();
    fresh.$client.close();

    const upToDate = createTestDb();
    expect(backupIfPending(upToDate, { file: path.join(tmp, 'x.db') })).toBeNull();
    expect(backupIfPending(upToDate, { file: ':memory:' })).toBeNull();
    expect(fs.readdirSync(tmp).filter((n) => n.startsWith('backup-'))).toEqual([]);
  });
});

describe('signal handlers (sync.md §1)', () => {
  const fakeProcess = () => Object.assign(new EventEmitter(), { exit: vi.fn() });

  it("leaves the exit to Next's own listener when one is registered", async () => {
    createTestDb();
    const proc = fakeProcess();
    const nextCleanup = vi.fn();
    proc.on('SIGTERM', nextCleanup); // start-server registers before instrumentation register()
    installSignalHandlers(proc);
    proc.emit('SIGTERM', 'SIGTERM');
    await vi.waitFor(() => expect(runtime().db).toBeNull()); // shutdown() ran
    await new Promise((r) => setTimeout(r, 5));
    expect(nextCleanup).toHaveBeenCalledWith('SIGTERM');
    expect(proc.exit).not.toHaveBeenCalled();
  });

  it('exits 0 after shutdown when it is the only listener', async () => {
    createTestDb();
    const proc = fakeProcess();
    installSignalHandlers(proc);
    proc.emit('SIGINT', 'SIGINT');
    await vi.waitFor(() => expect(proc.exit).toHaveBeenCalledWith(0));
    expect(runtime().db).toBeNull();
    expect(runtime().stop.signal.aborted).toBe(true);
  });
});
