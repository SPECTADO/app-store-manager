import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import type { UserActionResult } from '@/lib/services/users';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { UserRowActions } from './user-row-actions';
import { runUserRowOp, userRowOps } from './user-row-op';

const idle: UserActionResult = { ok: true, message: '' };
const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};

let memberId: string;
beforeEach(() => {
  jar = {};
  const db = createTestDb();
  jar[sessionCookieName()] = createSession(insertAdmin(db).id).token;
  memberId = insertMember(db).id;
});

/** Runs row actions in order through the single row reducer, as useActionState does, returning the shown state. */
async function submitInOrder(ops: Record<string, string>[]): Promise<UserActionResult> {
  let state = idle;
  for (const fields of ops) state = await runUserRowOp(state, form({ userId: memberId, ...fields }));
  return state;
}

describe('UserRowActions: one result per row, the latest wins', () => {
  it('Disable then Enable shows "User enabled", not the earlier disable message', async () => {
    const state = await submitInOrder([{ op: 'disable' }, { op: 'enable' }]);
    expect(state).toMatchObject({ ok: true, message: 'User enabled' });
  });

  it('a later refusal replaces an earlier success', async () => {
    const state = await submitInOrder([{ op: 'role', role: 'admin' }, { op: 'disable' }, { op: 'reissue' }]);
    expect(state.ok).toBe(false);
    if (!state.ok) expect(state.error.kind).toBe('guard');
  });

  it('a reissued invite link does not outlive a later action', async () => {
    const reissued = await submitInOrder([{ op: 'reissue' }]);
    expect(reissued.inviteUrl).toContain('/invite/');
    const after = await runUserRowOp(reissued, form({ op: 'revoke', userId: memberId }));
    expect(after.ok).toBe(true);
    expect(after.inviteUrl).toBeUndefined();
  });

  it('refuses an unknown op without calling any action', async () => {
    for (const op of ['', 'toString', '__proto__', 'delete']) {
      expect(await runUserRowOp(idle, form({ op, userId: memberId }))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    }
    expect(await runUserRowOp(idle, form({ userId: memberId }))).toMatchObject({ ok: false });
  });

  it('every dialog posts a known op through the shared row action', () => {
    const ops = (status: 'active' | 'disabled') =>
      [
        ...renderToStaticMarkup(
          h(UserRowActions, { userId: memberId, email: 'm@acme.example', role: 'member', status, isSelf: false }),
        ).matchAll(/name="op" value="([^"]*)"/g),
      ].map((m) => m[1]);
    expect(ops('active')).toEqual(['reissue', 'role', 'disable', 'revoke']);
    expect(ops('disabled')).toEqual(['reissue', 'role', 'enable', 'revoke']);
    for (const op of [...ops('active'), ...ops('disabled')]) expect(Object.keys(userRowOps)).toContain(op);
  });
});
