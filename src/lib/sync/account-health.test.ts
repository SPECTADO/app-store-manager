import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { storeAccounts } from '@/db/schema';
import type { AppDb } from '@/lib/db';
import { createTestDb } from '@/test/db';
import { patchAccountHealth } from './account-health';

let database: AppDb;
let accountId: string;

const health = () => database.select().from(storeAccounts).where(eq(storeAccounts.id, accountId)).get()?.health;

beforeEach(() => {
  database = createTestDb();
  accountId = database
    .insert(storeAccounts)
    .values({
      store: 'apple',
      label: 'Acme',
      keyIdentity: 'KEY0000001',
      issuerId: '00000000-0000-0000-0000-000000000000',
      secretEnc: 'x',
      secretUpdatedAt: new Date(0),
      health: { lastOkAt: 1, rateLimit: { limit: 3500, remaining: 10, at: 1 } },
    })
    .returning()
    .get().id;
});

describe('patchAccountHealth (design v2-rework §4.2)', () => {
  it('reads the current health, applies the patch and keeps the other fields', () => {
    patchAccountHealth(accountId, (h) => ({ ...h, usersAccess: { status: 'ok', at: 5 } }));
    patchAccountHealth(accountId, (h) => ({ ...h, lastOkAt: 2 }));
    expect(health()).toEqual({ lastOkAt: 2, rateLimit: { limit: 3500, remaining: 10, at: 1 }, usersAccess: { status: 'ok', at: 5 } });
  });

  it('hands the patch a copy, so it cannot mutate the stored object by accident', () => {
    let seen: unknown;
    patchAccountHealth(accountId, (h) => {
      seen = h;
      return { ...h, deferredUntil: 9 };
    });
    expect(seen).toEqual({ lastOkAt: 1, rateLimit: { limit: 3500, remaining: 10, at: 1 } });
    expect(health()?.deferredUntil).toBe(9);
  });

  it('can remove a field', () => {
    patchAccountHealth(accountId, (h) => ({ ...h, usersAccess: { status: 'forbidden', at: 5 } }));
    patchAccountHealth(accountId, (h) => {
      delete h.usersAccess;
      return h;
    });
    expect(health()?.usersAccess).toBeUndefined();
    expect(health()?.lastOkAt).toBe(1);
  });

  it('runs inside a caller transaction and rolls back with it', () => {
    expect(() =>
      database.transaction((tx) => {
        patchAccountHealth(accountId, (h) => ({ ...h, lastOkAt: 99 }), tx);
        expect(tx.select().from(storeAccounts).where(eq(storeAccounts.id, accountId)).get()?.health.lastOkAt).toBe(99);
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(health()?.lastOkAt).toBe(1);
  });

  it('is a no-op for an unknown account', () => {
    let called = false;
    patchAccountHealth('missing', (h) => {
      called = true;
      return h;
    });
    expect(called).toBe(false);
  });
});
