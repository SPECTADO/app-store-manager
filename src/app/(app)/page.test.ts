import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import type { AppDb } from '@/lib/db';
import { createProduct } from '@/lib/services/products';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));

import DashboardPage from './page';

let database: AppDb;
beforeEach(() => {
  jar = {};
  database = createTestDb();
});

async function renderedJson(): Promise<string> {
  const tree = await DashboardPage({ searchParams: Promise.resolve({}) });
  const seen = new WeakSet<object>();
  return JSON.stringify(tree, (_k, v: unknown) => {
    if (typeof v === 'function') return undefined;
    if (typeof v === 'object' && v !== null) {
      if (seen.has(v)) return undefined;
      seen.add(v);
    }
    return v;
  });
}

describe('dashboard page', () => {
  it('keeps a "New product" entry point for admins once products exist', async () => {
    const admin = insertAdmin(database);
    jar[sessionCookieName()] = createSession(admin.id).token;
    expect(await renderedJson()).toContain('/products/new'); // empty state
    await createProduct(admin, 'Tickets');
    const json = await renderedJson();
    expect(json).toContain('/products/new');
    expect(json).toContain('New product');
  });

  it('does not offer product creation to members', async () => {
    const admin = insertAdmin(database);
    await createProduct(admin, 'Tickets');
    jar[sessionCookieName()] = createSession(insertMember(database).id).token;
    expect(await renderedJson()).not.toContain('/products/new');
  });
});
