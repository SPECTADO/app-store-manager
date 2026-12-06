import { eq } from 'drizzle-orm';
import { storeAccounts } from '@/db/schema';
import { type AppDb, db } from '@/lib/db';
import type { AccountHealth } from '@/lib/domain/types';

/** A transaction handle of the app database. */
export type HealthTx = Parameters<Parameters<AppDb['transaction']>[0]>[0];

/**
 * The only write path of `store_accounts.health` for the sync, the scheduler and the account path (design v2-rework
 * §4.2, ADR-0027). `health` is one JSON column written by several paths (sync ok/error, Apple deferral, store-user
 * access), so every write is a read-modify-write inside one transaction: a sync that overlaps a store-user read
 * cannot write an old `usersAccess` back, and vice versa.
 *
 * `patch` gets a copy of the current health and returns the new value. Pass `tx` to run inside a caller's
 * transaction (the sync writes the snapshot and the health together). A missing account is a no-op.
 */
export function patchAccountHealth(
  accountId: string,
  patch: (health: AccountHealth) => AccountHealth,
  tx?: HealthTx,
): void {
  const apply = (t: HealthTx) => {
    const row = t.select({ health: storeAccounts.health }).from(storeAccounts).where(eq(storeAccounts.id, accountId)).get();
    if (!row) return;
    t.update(storeAccounts).set({ health: patch({ ...row.health }) }).where(eq(storeAccounts.id, accountId)).run();
  };
  if (tx) apply(tx);
  else db().transaction(apply);
}
