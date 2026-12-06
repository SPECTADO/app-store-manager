import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { storeAccounts } from '@/db/schema';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import type { AppDb } from '@/lib/db';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import StoreUsersIndexPage from './page';

let database: AppDb;
beforeEach(() => {
  jar = {};
  database = createTestDb();
});

async function digestOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as { digest?: string }).digest ?? String(e);
  }
  return '';
}

describe('/admin/store-users', () => {
  it('is admin-only', async () => {
    expect(await digestOf(StoreUsersIndexPage())).toContain('/login');
    jar[sessionCookieName()] = createSession(insertMember(database).id).token;
    expect(await digestOf(StoreUsersIndexPage())).toContain('/?denied=admin');
  });

  it('lists every account with its user-management status', async () => {
    jar[sessionCookieName()] = createSession(insertAdmin(database).id).token;
    const base = { secretEnc: 'x', secretUpdatedAt: new Date() };
    database.insert(storeAccounts).values({ ...base, id: 'a1', store: 'apple', label: 'Apple A', keyIdentity: 'KEY1', health: { usersAccess: { status: 'ok', at: 1 } } }).run();
    database.insert(storeAccounts).values({ ...base, id: 'a2', store: 'google', label: 'Google B', keyIdentity: 'sa@x.example', health: { usersAccess: { status: 'forbidden', at: 1 } } }).run();
    database.insert(storeAccounts).values({ ...base, id: 'a3', store: 'google', label: 'Google C', keyIdentity: 'sb@x.example' }).run();
    const html = renderToStaticMarkup(await StoreUsersIndexPage());
    expect(html).toContain('Apple A');
    expect(html).toContain('ready');
    expect(html).toContain('needs setup');
    expect(html).toContain('not checked');
    expect(html).toContain('/admin/accounts/a1/users');
  });
});
