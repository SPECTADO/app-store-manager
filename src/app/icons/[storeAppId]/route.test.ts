import { beforeEach, describe, expect, it, vi } from 'vitest';
import { appIcons, products, storeAccounts, storeApps } from '@/db/schema';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import type { AppDb } from '@/lib/db';
import { solidPng } from '@/lib/stores/mock/icon';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));

import { GET } from './route';

let database: AppDb;
beforeEach(() => {
  jar = {};
  database = createTestDb();
});

function insertApp() {
  const admin = insertAdmin(database);
  const account = database
    .insert(storeAccounts)
    .values({ store: 'apple', label: 'Team', keyIdentity: 'ABCDE12345', issuerId: crypto.randomUUID(), secretEnc: 'v1:x', secretUpdatedAt: new Date(), createdById: admin.id })
    .returning()
    .get();
  const product = database.insert(products).values({ name: 'Tickets' }).returning().get();
  return database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store: 'apple', storeRef: '1500000001', name: 'Tickets' })
    .returning()
    .get();
}

const get = (id: string) => GET(new Request(`http://localhost/icons/${id}`), { params: Promise.resolve({ storeAppId: id }) });

describe('GET /icons/[storeAppId] (ADR-0020)', () => {
  it('401 without a session, 404 without stored bytes, else the bytes with their sniffed type', async () => {
    const app = insertApp();
    const png = solidPng([10, 20, 30], 4);
    database.insert(appIcons).values({ storeAppId: app.id, status: 'ok', sourceKey: 'k', contentType: 'image/png', bytes: Buffer.from(png), fetchedAt: new Date(1), attemptedAt: new Date(1) }).run();

    expect((await get(app.id)).status).toBe(401);

    jar[sessionCookieName()] = createSession(insertMember(database).id).token;
    expect((await get('nope')).status).toBe(404);
    const res = await get(app.id);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toContain('private');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
  });
});
