import { eq } from 'drizzle-orm';
import { snapshots, storeAccounts, storeApps } from '@/db/schema';
import type { SnapshotRow, StoreAccountRow, StoreAppRow } from '@/db/schema';
import { attentionCount } from '@/lib/domain/dashboard';
import { classifyApple } from '@/lib/domain/classify-apple';
import { classifyGoogle, sawApprovedNotPublished } from '@/lib/domain/classify-google';
import { SNAPSHOT_SCHEMA } from '@/lib/domain/types';
import type { AccountHealth, SnapshotError, StoreSnapshot, SyncTrigger } from '@/lib/domain/types';
import { db } from '@/lib/db';
import { log, redact } from '@/lib/log';
import { runtime } from '@/lib/runtime';
import { StoreError, isStoreError } from '@/lib/stores/errors';
import { registry } from '@/lib/stores/registry';

export type { SyncTrigger } from '@/lib/domain/types';

/** A manual refresh of an app that was synced successfully less than this long ago returns the stored snapshot. */
export const MANUAL_THROTTLE_MS = 30_000;

export interface RefreshOptions {
  /** ms epoch clock; tests inject a fake one */
  now?: () => number;
}

const HEALTH_ERROR_KINDS: readonly string[] = ['auth', 'permission', 'rate_limited'];

/**
 * Syncs one store app into its snapshot row (sync.md §3). Joins an in-flight read for 'schedule'; every other
 * trigger shares ONE re-run that starts after the in-flight read finished, so the post-mutation snapshot never shows
 * pre-mutation state. 'manual' is throttled to one real read per 30 s. Store errors are recorded on the snapshot
 * (data kept), never thrown. Returns the snapshot row, or null if the app no longer exists. After shutdown() began it
 * makes no new store read and returns the stored snapshot (joining a running read still works).
 */
export function refreshApp(
  storeAppId: string,
  trigger: SyncTrigger,
  opts: RefreshOptions = {},
): Promise<SnapshotRow | null> {
  const now = opts.now ?? Date.now;
  const rt = runtime();
  const inflight = rt.inflight;
  const entry = inflight.get(storeAppId);
  if (entry) {
    if (trigger === 'schedule') return entry.promise;
    entry.rerun ??= entry.promise.then(() => refreshApp(storeAppId, 'action', opts));
    return entry.rerun;
  }
  // Shutting down: start no new store read (a Google edit could be left open by the exit); the stored row stands.
  if (rt.stop.signal.aborted) return Promise.resolve(readSnapshot(storeAppId));
  if (trigger === 'manual') {
    const current = readSnapshot(storeAppId);
    if (current && current.status === 'ok' && current.attemptedAt.getTime() > now() - MANUAL_THROTTLE_MS) {
      return Promise.resolve(current);
    }
  }
  // The async body only reaches its `finally` after an await, i.e. after the entry below is registered.
  const promise: Promise<SnapshotRow | null> = (async () => {
    try {
      return await syncOnce(storeAppId, now);
    } finally {
      inflight.delete(storeAppId); // one entry per app at a time: the shared re-run registers its own on start
    }
  })();
  inflight.set(storeAppId, { promise });
  return promise;
}

function readSnapshot(storeAppId: string): SnapshotRow | null {
  return db().select().from(snapshots).where(eq(snapshots.storeAppId, storeAppId)).get() ?? null;
}

function loadApp(storeAppId: string): { app: StoreAppRow; account: StoreAccountRow } | null {
  const row = db()
    .select({ app: storeApps, account: storeAccounts })
    .from(storeApps)
    .innerJoin(storeAccounts, eq(storeApps.storeAccountId, storeAccounts.id))
    .where(eq(storeApps.id, storeAppId))
    .get();
  return row ?? null;
}

async function readAndClassify(
  app: StoreAppRow,
  account: StoreAccountRow,
  prev: StoreSnapshot | null,
  t0: number,
  now: () => number,
): Promise<{ snapshot: StoreSnapshot; rateLimit: { limit: number; remaining: number } | null }> {
  if (app.store === 'apple') {
    const state = await registry.apple(account).readAppState(app.storeRef);
    const snapshot = classifyApple(state, { app, prev, now: now(), durationMs: now() - t0 });
    return { snapshot, rateLimit: state.rateLimit };
  }
  const state = await registry.google(account).readAppState(app.storeRef);
  const snapshot = classifyGoogle(state, { app, prev, now: now(), durationMs: now() - t0 });
  return { snapshot, rateLimit: null };
}

async function syncOnce(storeAppId: string, now: () => number): Promise<SnapshotRow | null> {
  const loaded = loadApp(storeAppId);
  if (!loaded) return null;
  const { app, account } = loaded;
  const prev = readSnapshot(storeAppId)?.data ?? null;
  const t0 = now();
  try {
    const { snapshot, rateLimit } = await readAndClassify(app, account, prev, t0, now);
    writeOk(app, account.id, snapshot, rateLimit, t0, now);
  } catch (e) {
    writeError(app, account.id, e, t0, now);
  }
  return readSnapshot(storeAppId);
}

function writeOk(
  app: StoreAppRow,
  accountId: string,
  snapshot: StoreSnapshot,
  rateLimit: { limit: number; remaining: number } | null,
  t0: number,
  now: () => number,
): void {
  const at = now();
  const values = {
    storeAppId: app.id,
    schemaVersion: snapshot.schema,
    status: 'ok' as const,
    dataFetchedAt: new Date(at),
    attemptedAt: new Date(at),
    durationMs: Math.max(0, at - t0),
    error: null,
    data: snapshot,
    attention: attentionCount(snapshot.entries),
  };
  db().transaction((tx) => {
    tx.insert(snapshots)
      .values(values)
      .onConflictDoUpdate({ target: snapshots.storeAppId, set: values })
      .run();
    const account = tx.select().from(storeAccounts).where(eq(storeAccounts.id, accountId)).get();
    if (account) {
      const health: AccountHealth = { ...account.health, lastOkAt: at };
      if (rateLimit) health.rateLimit = { ...rateLimit, at };
      const lastKind = health.lastError?.kind;
      if (lastKind === 'auth' || lastKind === 'permission') delete health.lastError;
      tx.update(storeAccounts).set({ health }).where(eq(storeAccounts.id, accountId)).run();
    }
    if (app.store === 'google' && app.managedPublishing === 'unknown' && sawApprovedNotPublished(snapshot)) {
      tx.update(storeApps).set({ managedPublishing: 'on' }).where(eq(storeApps.id, app.id)).run();
    }
  });
}

function toSnapshotError(e: unknown, app: StoreAppRow, at: number): SnapshotError {
  if (isStoreError(e)) return { ...e.toJSON(), at };
  const message = e instanceof Error ? e.message : 'Unexpected error';
  const fallback = new StoreError({ kind: 'unknown', store: app.store, op: 'sync', message: String(redact(message)) });
  return { ...fallback.toJSON(), at };
}

function writeError(app: StoreAppRow, accountId: string, e: unknown, t0: number, now: () => number): void {
  const at = now();
  if (!isStoreError(e)) log.error('sync failed with an unexpected error', { storeAppId: app.id, error: e });
  const error = toSnapshotError(e, app, at);
  const values = {
    storeAppId: app.id,
    schemaVersion: SNAPSHOT_SCHEMA,
    status: 'error' as const,
    attemptedAt: new Date(at),
    durationMs: Math.max(0, at - t0),
    error,
  };
  db().transaction((tx) => {
    // data, dataFetchedAt, schemaVersion and attention are deliberately not in `set`: errors never erase data
    tx.insert(snapshots)
      .values({ ...values, data: null })
      .onConflictDoUpdate({
        target: snapshots.storeAppId,
        set: { status: values.status, attemptedAt: values.attemptedAt, durationMs: values.durationMs, error },
      })
      .run();
    if (HEALTH_ERROR_KINDS.includes(error.kind)) {
      const account = tx.select().from(storeAccounts).where(eq(storeAccounts.id, accountId)).get();
      if (account) {
        const health: AccountHealth = { ...account.health, lastError: { ...error } };
        tx.update(storeAccounts).set({ health }).where(eq(storeAccounts.id, accountId)).run();
      }
    }
  });
}
