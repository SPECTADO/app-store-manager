import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, products } from '@/db/schema';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import { db } from '@/lib/db';
import { runMigrations } from '@/lib/db/migrate';
import { resetRuntime } from '@/lib/runtime';
import { insertAdmin, insertMember } from '@/test/actors';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { backupNowAction, restoreFromS3Action, saveTargetAction, testTargetAction } from './actions';
import BackupPage from './page';
import { backupTarget } from '@/db/schema';
import { fakeS3 } from '@/test/fake-s3';
import { GET as download } from './download/route';
import { POST as restore } from './restore/route';

let dir: string;
beforeEach(() => {
  jar = {};
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-backup-routes-'));
  process.env.DATABASE_PATH = path.join(dir, 'store-manager.db');
  resetRuntime();
  runMigrations(db());
});
afterEach(() => {
  resetRuntime();
  process.env.DATABASE_PATH = ':memory:';
  fs.rmSync(dir, { recursive: true, force: true });
});

const signIn = (role: 'admin' | 'member') => {
  const actor = role === 'admin' ? insertAdmin(db()) : insertMember(db());
  jar[sessionCookieName()] = createSession(actor.id).token;
  return actor;
};

function restoreRequest(bytes: Uint8Array<ArrayBuffer>, confirm: string, origin: string | null = 'http://localhost:3000') {
  const body = new FormData();
  body.set('file', new File([bytes], 'b.smbak'));
  body.set('confirm', confirm);
  return new Request('http://localhost:3000/admin/backup/restore', {
    method: 'POST',
    body,
    headers: origin ? { origin, host: 'localhost:3000' } : { host: 'localhost:3000' },
  });
}

describe('backup routes (docs/design/backup.md §3)', () => {
  it('download: 401 signed out, 403 for members, the encrypted file for admins (audited)', async () => {
    expect((await download()).status).toBe(401);
    signIn('member');
    expect((await download()).status).toBe(403);
    signIn('admin');
    const res = await download();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toMatch(/attachment; filename="store-manager-\d{8}T\d{6}Z\.smbak"/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Buffer.from(bytes.subarray(0, 5)).toString()).toBe('SMBAK');
    expect(db().select().from(auditLog).where(eq(auditLog.action, 'backup.download')).all()).toHaveLength(1);
  });

  it('restore: refuses a foreign origin, members, a missing token and a bad file; restores a good one', async () => {
    signIn('admin');
    db().insert(products).values({ name: 'In backup' }).run();
    const bytes = new Uint8Array(await (await download()).arrayBuffer());
    db().insert(products).values({ name: 'After backup' }).run();

    expect((await restore(restoreRequest(bytes, 'RESTORE', 'https://evil.example.com'))).status).toBe(403);
    expect((await restore(restoreRequest(bytes, 'RESTORE', null))).status).toBe(403);
    expect((await restore(restoreRequest(bytes, 'restore'))).status).toBe(400);
    const bad = await restore(restoreRequest(new TextEncoder().encode('nope'), 'RESTORE'));
    expect(bad.status).toBe(422);
    expect((await bad.json()).message).toMatch(/Not a Store Manager backup/);

    const admin = jar[sessionCookieName()];
    signIn('member');
    expect((await restore(restoreRequest(bytes, 'RESTORE'))).status).toBe(403);
    jar[sessionCookieName()] = admin!;

    const ok = await restore(restoreRequest(bytes, 'RESTORE'));
    expect(ok.status).toBe(200);
    expect(db().select({ name: products.name }).from(products).all().map((p) => p.name)).toEqual(['In backup']);
  });

  it('the page lists S3 backups and never carries the S3 secret', async () => {
    signIn('admin');
    const form = new FormData();
    for (const [k, v] of Object.entries({ enabled: 'on', endpoint: 'http://minio.local:9000', region: 'us-east-1', bucket: 'backups', prefix: 'sm', forcePathStyle: 'on', accessKeyId: 'AKID', secretAccessKey: 'very-secret-value', cron: '0 3 * * 0', keep: '8' })) form.set(k, v);
    expect(await saveTargetAction({ ok: true, message: '' }, form)).toMatchObject({ ok: true });
    const s3 = fakeS3();
    s3.objects.set('sm/store-manager-20261011T030000Z.smbak', { body: Buffer.from('x'), lastModified: Date.UTC(2026, 9, 11, 3) });
    vi.stubGlobal('fetch', s3.fetch);
    try {
      const tree = await BackupPage({ searchParams: Promise.resolve({}) });
      const seen = new WeakSet<object>();
      const json = JSON.stringify(tree, (_k, v: unknown) => {
        if (typeof v === 'function') return undefined;
        if (typeof v === 'object' && v !== null) {
          if (seen.has(v)) return undefined;
          seen.add(v);
        }
        return v;
      });
      expect(json).toContain('store-manager-20261011T030000Z.smbak');
      const enc = db().select().from(backupTarget).get()?.secretEnc ?? 'unreachable';
      for (const needle of ['very-secret-value', enc, 'secretEnc']) expect(json).not.toContain(needle);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('server actions are admin-only', async () => {
    signIn('member');
    const idle = { ok: true as const, message: '' };
    const redirected = async (p: Promise<unknown>) => p.then(() => '', (e: { digest?: string }) => e.digest ?? '');
    expect(await redirected(saveTargetAction(idle, new FormData()))).toContain('/?denied=admin');
    expect(await redirected(testTargetAction())).toContain('/?denied=admin');
    expect(await redirected(backupNowAction())).toContain('/?denied=admin');
    expect(await redirected(restoreFromS3Action(idle, new FormData()))).toContain('/?denied=admin');
  });
});
