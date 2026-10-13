import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hashPassword } from '@/lib/auth/password';
import { MAX_EMAIL_FAILURES } from '@/lib/auth/rate-limit';
import { idleResult } from '@/lib/actions/result';
import { insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';

const set = vi.fn();
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set }),
  headers: async () => new Headers({ 'user-agent': 'vitest' }),
}));

import { loginAction } from './actions';

const form = (email: string, password: string, next?: string) => {
  const f = new FormData();
  f.set('email', email);
  f.set('password', password);
  if (next) f.set('next', next);
  return f;
};

async function redirectOf(p: Promise<unknown>): Promise<string | null> {
  try {
    await p;
  } catch (e) {
    const d = (e as { digest?: string }).digest ?? '';
    return d.startsWith('NEXT_REDIRECT') ? (d.split(';')[2] ?? null) : null;
  }
  return null;
}

beforeEach(() => {
  set.mockClear();
});

describe('loginAction', () => {
  it('sets an HttpOnly SameSite=Lax cookie and redirects to a safe next', async () => {
    const db = createTestDb();
    const u = insertMember(db, { passwordHash: await hashPassword('correct horse battery') });
    const target = await redirectOf(loginAction(idleResult, form(u.email, 'correct horse battery', '/audit')));
    expect(target).toBe('/audit');
    expect(set).toHaveBeenCalledWith('sm_session', expect.any(String), expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/' }));
  });

  it('ignores an open-redirect next', async () => {
    const db = createTestDb();
    const u = insertMember(db, { passwordHash: await hashPassword('correct horse battery') });
    expect(await redirectOf(loginAction(idleResult, form(u.email, 'correct horse battery', '//evil.com')))).toBe('/');
  });

  it('gives the same generic error for unknown user, bad password and lockout', async () => {
    const db = createTestDb();
    const u = insertMember(db, { passwordHash: await hashPassword('correct horse battery') });
    const unknown = await loginAction(idleResult, form('nobody@acme.example', 'whatever whatever'));
    const wrong = await loginAction(idleResult, form(u.email, 'wrong password!!'));
    for (let i = 0; i < MAX_EMAIL_FAILURES; i++) await loginAction(idleResult, form(u.email, 'wrong password!!'));
    const locked = await loginAction(idleResult, form(u.email, 'correct horse battery'));
    expect(unknown).toEqual(wrong);
    expect(locked).toEqual(wrong);
    expect(wrong).toMatchObject({ ok: false, error: { message: 'Invalid email or password' } });
    expect(set).not.toHaveBeenCalled();
  });
});
