import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { disableUserAction, inviteUserAction } from './actions';

const idle = { ok: true as const, message: '' };
const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return ((e as { digest?: string }).digest ?? '').split(';')[2] ?? '';
  }
  return '';
}

beforeEach(() => {
  jar = {};
});

describe('users admin actions', () => {
  it('redirect members to /?denied=admin and anonymous callers to /login', async () => {
    const db = createTestDb();
    const member = insertMember(db);
    expect(await redirectOf(inviteUserAction(idle, form({ email: 'a@b.example', role: 'member' })))).toBe('/login');
    jar[sessionCookieName()] = createSession(member.id).token;
    expect(await redirectOf(inviteUserAction(idle, form({ email: 'a@b.example', role: 'member' })))).toBe('/?denied=admin');
    expect(await redirectOf(disableUserAction(idle, form({ userId: member.id })))).toBe('/?denied=admin');
  });

  it('admin invites; the URL is returned and bad input gives field errors', async () => {
    const db = createTestDb();
    const admin = insertAdmin(db);
    jar[sessionCookieName()] = createSession(admin.id).token;
    const ok = await inviteUserAction(idle, form({ email: 'New@Acme.example', name: 'N', role: 'member' }));
    expect(ok).toMatchObject({ ok: true, inviteUrl: expect.stringContaining('/invite/') });
    const bad = await inviteUserAction(idle, form({ email: 'nope', role: 'root' }));
    expect(bad.ok).toBe(false);
    const self = await disableUserAction(idle, form({ userId: admin.id }));
    expect(self).toMatchObject({ ok: false, error: { kind: 'guard' } });
  });
});
