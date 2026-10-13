import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb } from '@/test/db';
import { insertAdmin, insertMember } from '@/test/actors';
import type { AppDb } from '@/lib/db';
import { createSession, sessionCookieName } from './session';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name in jar ? { name, value: jar[name] } : undefined),
    set: vi.fn(),
  }),
}));

import { getActor, requireAdmin, requireUser } from './guards';

let database: AppDb;

beforeEach(() => {
  database = createTestDb();
  jar = {};
});

async function redirectTarget(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const digest = (e as { digest?: string }).digest ?? '';
    // NEXT_REDIRECT;<type>;<url>;<status>;
    expect(digest).toMatch(/^NEXT_REDIRECT/);
    return digest.split(';')[2] ?? '';
  }
  throw new Error('expected a redirect');
}

describe('guards', () => {
  it('getActor is null without a cookie or with a bad token', async () => {
    expect(await getActor()).toBeNull();
    jar[sessionCookieName()] = 'bogus';
    expect(await getActor()).toBeNull();
  });

  it('requireUser redirects to /login when signed out', async () => {
    expect(await redirectTarget(requireUser())).toBe('/login');
  });

  it('requireUser returns the actor for a valid session', async () => {
    const member = insertMember(database);
    jar[sessionCookieName()] = createSession(member.id).token;
    expect(await requireUser()).toEqual(member);
  });

  it('requireAdmin lets admins through and redirects members', async () => {
    const admin = insertAdmin(database);
    const member = insertMember(database);
    jar[sessionCookieName()] = createSession(admin.id).token;
    expect(await requireAdmin()).toEqual(admin);
    jar[sessionCookieName()] = createSession(member.id).token;
    expect(await redirectTarget(requireAdmin())).toBe('/?denied=admin');
  });

  it('requireAdmin redirects signed-out visitors to /login', async () => {
    expect(await redirectTarget(requireAdmin())).toBe('/login');
  });
});
