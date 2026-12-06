import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import type { AppDb } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';
import { StoreError } from '@/lib/stores/errors';
import { insertAdmin } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';
import { INTERRUPTED_MESSAGE, SYSTEM_ACTOR, type AuditStart, isSystemActor, recordAudit, sweepInterrupted, withAudit } from './audit';
import { AUDIT_PARAM_KEYS, filterParams } from './params';

let database: AppDb;
let start: AuditStart & { actor: Actor };
const rows = () => database.select().from(auditLog).all();

beforeEach(() => {
  database = createTestDb();
  const actor = insertAdmin(database);
  start = {
    actor,
    action: 'apple.tf.build_add',
    target: "Acme Tickets · TestFlight 'Beta' ← 3.3.0 (415)",
    store: 'apple',
    params: { buildId: 'b1', groupId: 'g1', bogus: 'dropped' },
  };
});

describe('withAudit', () => {
  it('writes the row as pending BEFORE fn runs, then finalizes ok', async () => {
    const clock = createFakeClock();
    let seen: unknown;
    const result = await withAudit(
      start,
      async () => {
        seen = rows()[0];
        clock.advance(250);
        return 42;
      },
      clock.now,
    );
    expect(result).toBe(42);
    expect(seen).toMatchObject({ outcome: 'pending', action: 'apple.tf.build_add', finishedAt: null });
    const [row] = rows();
    expect(row).toMatchObject({ outcome: 'ok', durationMs: 250, userEmail: start.actor.email, store: 'apple' });
    expect(row?.params).toEqual({ buildId: 'b1', groupId: 'g1' });
    expect(row?.finishedAt).not.toBeNull();
  });

  it('finalizes a StoreError with kind, code and message, and rethrows it', async () => {
    const err = new StoreError({
      kind: 'state_conflict',
      store: 'apple',
      op: 'addBuildToGroup',
      code: 'STATE_ERROR',
      details: [{ detail: 'Build is expired' }],
    });
    await expect(withAudit(start, async () => Promise.reject(err))).rejects.toBe(err);
    expect(rows()[0]).toMatchObject({
      outcome: 'error',
      errorKind: 'state_conflict',
      errorCode: 'STATE_ERROR',
    });
    expect(rows()[0]?.errorMessage).toContain('Build is expired');
  });

  it('maps GuardError to guard and other errors to internal', async () => {
    await expect(withAudit(start, async () => Promise.reject(new GuardError('Not allowed')))).rejects.toThrow('Not allowed');
    await expect(withAudit(start, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    const [a, b] = rows();
    expect(a).toMatchObject({ errorKind: 'guard', errorMessage: 'Not allowed' });
    expect(b).toMatchObject({ errorKind: 'internal', errorMessage: 'boom' });
  });

  it('persists progress per step and keeps StoreError progress on failure', async () => {
    const err = new StoreError({ kind: 'transient', store: 'apple', op: 'submit', progress: { step: 'item', done: ['a'] } });
    await withAudit(start, async (onProgress) => {
      await onProgress({ step: 1 });
      expect(rows()[0]?.progress).toEqual({ step: 1 });
      await onProgress({ step: 2 });
      expect(rows()[0]?.progress).toEqual({ step: 2 });
    });
    expect(rows()[0]?.progress).toEqual({ step: 2 });
    await expect(withAudit(start, async () => Promise.reject(err))).rejects.toBe(err);
    expect(rows()[1]?.progress).toEqual({ step: 'item', done: ['a'] });
  });

  it('redacts secrets in the error message and params, and clips to 4 KB', async () => {
    const pem = '-----BEGIN PRIVATE KEY-----abc';
    await expect(withAudit({ ...start, params: { buildId: pem } }, async () => Promise.reject(new Error(pem)))).rejects.toThrow();
    await expect(withAudit(start, async () => Promise.reject(new Error('x'.repeat(10_000))))).rejects.toThrow();
    expect(rows()[0]?.params).toEqual({ buildId: '[redacted]' });
    expect(rows()[0]?.errorMessage).toBe('[redacted]');
    expect(Buffer.byteLength(rows()[1]?.errorMessage ?? '')).toBeLessThanOrEqual(4096);
  });

  it('records the scheduler as SYSTEM_ACTOR: userId null, userEmail "system (scheduler)" (stats.md §6)', async () => {
    const setup: AuditStart = {
      actor: SYSTEM_ACTOR,
      action: 'apple.stats.setup',
      target: 'Acme Tickets · Apple usage stats',
      store: 'apple',
      params: { appId: '1500000001', mode: 'create', trigger: 'schedule', url: 'https://x' },
    };
    await withAudit(setup, async () => undefined);
    expect(rows()[0]).toMatchObject({
      outcome: 'ok',
      userId: null,
      userEmail: 'system (scheduler)',
      action: 'apple.stats.setup',
      params: { appId: '1500000001', mode: 'create', trigger: 'schedule' },
    });
    expect(isSystemActor(SYSTEM_ACTOR)).toBe(true);
    expect(isSystemActor(start.actor)).toBe(false);
    expect(Object.isFrozen(SYSTEM_ACTOR)).toBe(true);
  });

  it('finalizes as internal when the thrown error cannot be described (kind outside the union)', async () => {
    const odd = new StoreError({ store: 'apple', op: 'addBuildToGroup', kind: 'server' as never, message: 'boom' });
    await expect(
      withAudit(start, async () => {
        throw odd;
      }),
    ).rejects.toBe(odd);
    expect(rows()[0]).toMatchObject({ outcome: 'error', errorKind: 'internal' });
  });

  it('does not call fn when the pending row cannot be written', async () => {
    const fn = vi.fn(async () => 1);
    await expect(withAudit({ ...start, actor: { ...start.actor, id: 'missing-user' } }, fn)).rejects.toThrow();
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('recordAudit and sweep', () => {
  it('records finished rows in one go', () => {
    const id = recordAudit({ ...start, action: 'user.invite', params: { role: 'member', secret: 'x' } }, { outcome: 'ok' });
    const okRow = database.select().from(auditLog).where(eq(auditLog.id, id)).get();
    expect(okRow).toMatchObject({ outcome: 'ok', params: { role: 'member' } });
    recordAudit(start, { outcome: 'error', errorKind: 'guard', errorMessage: 'Refused' });
    expect(rows()[1]).toMatchObject({ outcome: 'error', errorKind: 'guard', errorMessage: 'Refused' });
  });

  it('sweep turns pending rows into interrupted and keeps progress', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((r) => (release = r));
    const p = withAudit(start, async (onProgress) => {
      await onProgress({ step: 'release request' });
      await gate;
    });
    recordAudit(start, { outcome: 'ok' });
    expect(sweepInterrupted()).toBe(1);
    expect(rows()[0]).toMatchObject({
      outcome: 'error',
      errorKind: 'interrupted',
      errorMessage: INTERRUPTED_MESSAGE,
      progress: { step: 'release request' },
    });
    expect(rows()[1]?.outcome).toBe('ok');
    release();
    await p;
    // a late finalize must not overwrite the swept row
    expect(rows()[0]?.outcome).toBe('error');
    expect(sweepInterrupted()).toBe(0);
  });
});

describe('params allow-lists', () => {
  it('has an entry for every action and never lists secret-looking free text', () => {
    expect(Object.keys(AUDIT_PARAM_KEYS)).toHaveLength(53);
    for (const keys of Object.values(AUDIT_PARAM_KEYS)) {
      for (const k of keys) expect(k).not.toMatch(/email|notes|whatsNew|secret|password|token|p8|private/i);
    }
  });

  it('never lists personal data: emails and names go into target only (design v2-rework §6.2)', () => {
    for (const keys of Object.values(AUDIT_PARAM_KEYS)) {
      for (const k of keys) expect(k).not.toMatch(/email|username|firstName|lastName/i);
    }
  });

  it('v2 actions keep their allow-lists (design v2-rework §6.1)', () => {
    expect(AUDIT_PARAM_KEYS['apple.release.send']).toEqual([
      'versionId',
      'versionString',
      'buildId',
      'buildNumber',
      'releaseType',
      'phased',
      'steps',
    ]);
    // submissionId / reused are progress, not params
    expect(AUDIT_PARAM_KEYS['apple.release.send']).not.toContain('submissionId');
    expect(AUDIT_PARAM_KEYS['apple.release.send']).not.toContain('reused');
    expect(AUDIT_PARAM_KEYS['apple.tf.build_add']).toEqual(expect.arrayContaining(['steps', 'betaReview']));
    expect(AUDIT_PARAM_KEYS['google.link.set']).toEqual(['track', 'cleared']);
    expect(
      filterParams('apple.user.invite', {
        roles: ['DEVELOPER'],
        allAppsVisible: false,
        visibleAppIds: ['1'],
        email: 'erin@acme.example',
        firstName: 'Erin',
      }),
    ).toEqual({ roles: ['DEVELOPER'], allAppsVisible: false, visibleAppIds: ['1'] });
    expect(filterParams('google.link.set', { track: 'alpha', cleared: false, url: 'https://play.google.com/apps/testing/x' })).toEqual({
      track: 'alpha',
      cleared: false,
    });
  });

  it('drops unknown keys and undefined values', () => {
    expect(filterParams('google.release.rollout', { op: 'halt', versionCodes: [1], email: 'a@b.c', fraction: undefined })).toEqual({
      op: 'halt',
      versionCodes: [1],
    });
    expect(filterParams('user.enable', { anything: 1 })).toEqual({});
    expect(filterParams('user.enable', undefined)).toEqual({});
    expect(filterParams('account.bucket_set', { from: null, to: 'pubsite_prod_rev_1', label: 'x' })).toEqual({ from: null, to: 'pubsite_prod_rev_1' });
  });
});
