import { eq } from 'drizzle-orm';
import { products, storeAccounts, storeApps } from '@/db/schema';
import type { ProductRow, StoreAccountRow, StoreAppRow } from '@/db/schema';
import { GuardError, isGuardError } from '@/lib/actions/result';
import { recordAudit, withAudit } from '@/lib/audit/audit';
import type { AuditStart } from '@/lib/audit/audit';
import { db } from '@/lib/db';
import type { Actor, AuditAction, AuditErrorKind, Store } from '@/lib/domain/types';
import { log, logError, redact } from '@/lib/log';
import { runtime } from '@/lib/runtime';
import { patchAccountHealth } from '@/lib/sync/account-health';
import { refreshApp } from '@/lib/sync/sync-app';
import type { AppleStore } from '@/lib/stores/apple/interface';
import { isStoreError, storeErrorMessage } from '@/lib/stores/errors';
import type { ProgressFn, StoreErrorKind } from '@/lib/stores/errors';
import type { GoogleStore } from '@/lib/stores/google/interface';
import { registry } from '@/lib/stores/registry';

/**
 * Service plumbing (ARCHITECTURE.md §4): every mutating store call goes through runStoreAction =
 * fresh read → allowedActions guard (a refusal is audited as kind `guard`) → withAudit (pending) → adapter →
 * finalize → refreshApp(…, 'action') now and +20 s.
 */

/** Store reads are eventually consistent: one more refresh after the action (sync.md §3, delay UNCONFIRMED). */
export const POST_ACTION_REFRESH_DELAY_MS = 20_000;

export interface LoadedStoreApp {
  app: StoreAppRow;
  /** full row: passed to the registry only, never to page props */
  account: StoreAccountRow;
  product: ProductRow;
}

export type StoreFor<S extends Store> = S extends 'apple' ? AppleStore : GoogleStore;

export interface StoreActionContext<S extends Store> {
  loaded: LoadedStoreApp;
  store: StoreFor<S>;
}

export interface StoreActionSpec<S extends Store, T> {
  actor: Actor;
  storeAppId: string;
  /** must equal the app's store; refused otherwise */
  store: S;
  action: AuditAction;
  target: string | ((loaded: LoadedStoreApp) => string);
  params?: Record<string, unknown>;
  /** fresh read + allowedActions; throw GuardError to refuse (audited as kind `guard`, no store call) */
  check: (ctx: StoreActionContext<S>) => Promise<void>;
  /** the mutation; multi-step adapter methods get `onProgress` */
  run: (ctx: StoreActionContext<S> & { onProgress: ProgressFn }) => Promise<T>;
}

/** Store app + account + product, or GuardError('Store app not found'). */
export async function loadStoreApp(storeAppId: string): Promise<LoadedStoreApp> {
  const row = db()
    .select({ app: storeApps, account: storeAccounts, product: products })
    .from(storeApps)
    .innerJoin(storeAccounts, eq(storeApps.storeAccountId, storeAccounts.id))
    .innerJoin(products, eq(storeApps.productId, products.id))
    .where(eq(storeApps.id, storeAppId))
    .get();
  if (!row) throw new GuardError('Store app not found');
  return row;
}

export function storeFor(loaded: LoadedStoreApp & { app: { store: 'apple' } }): AppleStore;
export function storeFor(loaded: LoadedStoreApp & { app: { store: 'google' } }): GoogleStore;
export function storeFor(loaded: LoadedStoreApp): AppleStore | GoogleStore;
export function storeFor(loaded: LoadedStoreApp): AppleStore | GoogleStore {
  return loaded.app.store === 'apple' ? registry.apple(loaded.account) : registry.google(loaded.account);
}

/** Throws GuardError(message) unless `action` is in `allowed`. */
export function assertAllowed<A extends string>(allowed: readonly A[], action: A, message?: string): void {
  if (!allowed.includes(action)) {
    throw new GuardError(message ?? `This action is not available in the current state (${action})`);
  }
}

function scheduleDelayedRefresh(storeAppId: string): void {
  const rt = runtime();
  if (rt.stop.signal.aborted) return; // shutting down: the first cycle after the next boot refreshes the app
  const timer = setTimeout(() => {
    rt.timers.delete(timer);
    refreshApp(storeAppId, 'action').catch((e: unknown) => logError(e, 'delayed post-action refresh failed'));
  }, POST_ACTION_REFRESH_DELAY_MS);
  timer.unref();
  rt.timers.add(timer);
}

/** The audit outcome of a failure that happened before the mutation started (guard refusal, failed fresh read). */
function describeRefusal(e: unknown): { errorKind: AuditErrorKind; errorCode: string | null; errorMessage: string } {
  if (isStoreError(e)) {
    const json = e.toJSON();
    return { errorKind: json.kind, errorCode: json.code ?? null, errorMessage: storeErrorMessage(json) };
  }
  if (isGuardError(e)) return { errorKind: 'guard', errorCode: null, errorMessage: e.message };
  return { errorKind: 'internal', errorCode: null, errorMessage: String(redact(e instanceof Error ? e.message : 'Unexpected error')) };
}

/**
 * Runs a store mutation (see the module comment). The call is registered on runtime().actions until it settles, so
 * shutdown() waits for a running mutation and its post-action refresh before it closes the DB.
 */
export function runStoreAction<S extends Store, T>(spec: StoreActionSpec<S, T>): Promise<T> {
  if (runtime().backup.restoring) {
    return Promise.reject(new GuardError('A database restore is running. Try again in a minute.'));
  }
  const actions = runtime().actions;
  const running = runStoreActionBody(spec);
  actions.add(running);
  const remove = () => {
    actions.delete(running);
  };
  running.then(remove, remove);
  return running;
}

async function runStoreActionBody<S extends Store, T>(spec: StoreActionSpec<S, T>): Promise<T> {
  const base: AuditStart = {
    actor: spec.actor,
    action: spec.action,
    target: typeof spec.target === 'string' ? spec.target : 'Unknown store app',
    store: spec.store,
    storeAppId: null,
    ...(spec.params ? { params: spec.params } : {}),
  };

  let loaded: LoadedStoreApp | undefined;
  let ctx: StoreActionContext<S>;
  let start = base;
  try {
    loaded = await loadStoreApp(spec.storeAppId);
    if (loaded.app.store !== spec.store) throw new GuardError(`This is not a ${spec.store} app`);
    start = {
      ...base,
      target: typeof spec.target === 'string' ? spec.target : spec.target(loaded),
      productId: loaded.product.id,
      storeAppId: loaded.app.id,
      storeAccountId: loaded.account.id,
    };
    // Safe: the store check above guarantees storeFor returns the adapter type that S names.
    ctx = { loaded, store: storeFor(loaded) as StoreFor<S> };
    await spec.check(ctx);
    // A function target is resolved again after `check`, so it can name what the fresh read found.
    if (typeof spec.target !== 'string') start = { ...start, target: spec.target(loaded) };
  } catch (e) {
    recordAudit(start, { outcome: 'error', ...describeRefusal(e) });
    throw e;
  }

  let ran = false;
  try {
    return await withAudit(start, (onProgress) => {
      ran = true;
      return spec.run({ ...ctx, onProgress });
    });
  } finally {
    // A failed multi-step mutation may have changed the store, so the refresh runs on errors too.
    if (ran) {
      try {
        await refreshApp(spec.storeAppId, 'action');
      } catch (e) {
        log.error('post-action refresh failed', { storeAppId: spec.storeAppId, error: e });
      }
      scheduleDelayedRefresh(spec.storeAppId);
    }
  }
}

/** The one admin check of a service (design v2-rework §4.1, ADR-0027): the action's `requireAdmin` is not the only line. */
export function assertAdmin(actor: Actor): void {
  if (actor.role !== 'admin') throw new GuardError('Administrators only');
}

export type BatchItemResult<I, T> =
  | { item: I; status: 'ok'; value: T }
  | { item: I; status: 'refused'; message: string }
  | { item: I; status: 'error'; kind: StoreErrorKind | 'internal'; message: string }
  | { item: I; status: 'skipped'; message: string };

export interface StoreBatchSpec<S extends Store, I, P, T> {
  actor: Actor;
  storeAppId: string;
  store: S;
  action: AuditAction;
  /** 1..50, checked by the caller's zod schema */
  items: readonly I[];
  /** ONE fresh read for the whole batch; a throw refuses the whole batch (one audit row, no store write) */
  prepare: (ctx: StoreActionContext<S>) => Promise<P>;
  /** pure, per item: a string refuses that item */
  guard: (item: I, prepared: P) => string | null;
  target: (item: I, loaded: LoadedStoreApp, prepared: P) => string;
  params: (item: I, prepared: P) => Record<string, unknown>;
  run: (item: I, ctx: StoreActionContext<S> & { prepared: P }) => Promise<T>;
}

/** Failures after which the rest of a batch cannot succeed either: the remaining items are not attempted. */
const STOP_KINDS: ReadonlySet<string> = new Set<StoreErrorKind>(['auth', 'permission', 'rate_limited']);

/**
 * Runs the same mutation over several items (design v2-rework §4.2, ADR-0027): restore lock → load app → one
 * `prepare` read → per item, in order: pure `guard` (a refusal is one audit row of kind `guard`) → `withAudit`
 * (one pending-first row per item) → `run`. After `auth`, `permission` or `rate_limited` the remaining items are
 * `skipped` (not attempted, not audited). One `refreshApp(…, 'action')` and one +20 s refresh at the end if any
 * item ran. Registered on runtime().actions like runStoreAction. Returns one result per item, in order; a failed
 * `prepare` (or a missing app) is audited once and rethrown.
 */
export function runStoreBatch<S extends Store, I, P, T>(spec: StoreBatchSpec<S, I, P, T>): Promise<BatchItemResult<I, T>[]> {
  if (runtime().backup.restoring) {
    return Promise.reject(new GuardError('A database restore is running. Try again in a minute.'));
  }
  const actions = runtime().actions;
  const running = runStoreBatchBody(spec);
  actions.add(running);
  const remove = () => {
    actions.delete(running);
  };
  running.then(remove, remove);
  return running;
}

async function runStoreBatchBody<S extends Store, I, P, T>(
  spec: StoreBatchSpec<S, I, P, T>,
): Promise<BatchItemResult<I, T>[]> {
  const base: AuditStart = {
    actor: spec.actor,
    action: spec.action,
    target: 'Unknown store app',
    store: spec.store,
    storeAppId: null,
  };

  let loaded: LoadedStoreApp;
  let ctx: StoreActionContext<S>;
  let prepared: P;
  let start = base;
  try {
    loaded = await loadStoreApp(spec.storeAppId);
    if (loaded.app.store !== spec.store) throw new GuardError(`This is not a ${spec.store} app`);
    start = {
      ...base,
      target: loaded.product.name,
      productId: loaded.product.id,
      storeAppId: loaded.app.id,
      storeAccountId: loaded.account.id,
    };
    // Safe: the store check above guarantees storeFor returns the adapter type that S names.
    ctx = { loaded, store: storeFor(loaded) as StoreFor<S> };
    prepared = await spec.prepare(ctx);
  } catch (e) {
    recordAudit(start, { outcome: 'error', ...describeRefusal(e) });
    throw e;
  }

  const results: BatchItemResult<I, T>[] = [];
  let ran = false;
  let stoppedBy: string | null = null;
  try {
    for (const item of spec.items) {
      if (stoppedBy) {
        results.push({ item, status: 'skipped', message: `Not attempted: ${stoppedBy}` });
        continue;
      }
      const itemStart: AuditStart = {
        ...start,
        target: spec.target(item, loaded, prepared),
        params: spec.params(item, prepared),
      };
      const refusal = spec.guard(item, prepared);
      if (refusal !== null) {
        recordAudit(itemStart, { outcome: 'error', errorKind: 'guard', errorCode: null, errorMessage: refusal });
        results.push({ item, status: 'refused', message: refusal });
        continue;
      }
      try {
        const value = await withAudit(itemStart, () => {
          ran = true;
          return spec.run(item, { ...ctx, prepared });
        });
        results.push({ item, status: 'ok', value });
      } catch (e) {
        const { errorKind, errorMessage } = describeRefusal(e);
        if (errorKind === 'guard') {
          // a GuardError thrown inside `run` (a re-check on fresh data): withAudit finished the row as kind `guard`
          results.push({ item, status: 'refused', message: errorMessage });
        } else {
          // describeRefusal never yields 'interrupted' (that outcome is written by the boot sweep only)
          const kind = errorKind === 'interrupted' ? 'internal' : errorKind;
          results.push({ item, status: 'error', kind, message: errorMessage });
          if (STOP_KINDS.has(errorKind)) stoppedBy = `the store answered ${errorKind}`;
        }
      }
    }
  } finally {
    // A failed item may have changed the store, so the refresh runs whenever any item reached the store call.
    if (ran) {
      try {
        await refreshApp(spec.storeAppId, 'action');
      } catch (e) {
        log.error('post-action refresh failed', { storeAppId: spec.storeAppId, error: e });
      }
      scheduleDelayedRefresh(spec.storeAppId);
    }
  }
  return results;
}

export interface AccountActionContext<S extends Store> {
  account: StoreAccountRow;
  store: StoreFor<S>;
}

export interface AccountActionSpec<S extends Store, T> {
  actor: Actor;
  storeAccountId: string;
  store: S;
  action: AuditAction;
  target: string | ((account: StoreAccountRow) => string);
  params?: Record<string, unknown>;
  /** fresh read + pure guard; throw GuardError to refuse (audited as kind `guard`, no mutation) */
  check: (ctx: AccountActionContext<S>) => Promise<void>;
  run: (ctx: AccountActionContext<S> & { onProgress: ProgressFn }) => Promise<T>;
}

/** Store account row, or GuardError('Store account not found'). */
function loadStoreAccount(storeAccountId: string): StoreAccountRow {
  const row = db().select().from(storeAccounts).where(eq(storeAccounts.id, storeAccountId)).get();
  if (!row) throw new GuardError('Store account not found');
  return row;
}

/**
 * The account-level counterpart of runStoreAction (design v2-rework §4.2, ADR-0027), used by store-user management:
 * restore lock → load the account → store must match → actor must be admin → `check`. A failure up to here is one
 * finished audit row. Then `withAudit` pending-first (`storeAccountId` set, `storeAppId` / `productId` null) →
 * `run`. `health.usersAccess` is written afterwards, only through patchAccountHealth: `ok` on success, `forbidden`
 * on a `permission` StoreError (also from `check`). No refreshApp: store users are never snapshotted.
 * Registered on runtime().actions until it settles.
 */
export function runAccountAction<S extends Store, T>(spec: AccountActionSpec<S, T>): Promise<T> {
  if (runtime().backup.restoring) {
    return Promise.reject(new GuardError('A database restore is running. Try again in a minute.'));
  }
  const actions = runtime().actions;
  const running = runAccountActionBody(spec);
  actions.add(running);
  const remove = () => {
    actions.delete(running);
  };
  running.then(remove, remove);
  return running;
}

function writeUsersAccess(accountId: string, status: 'ok' | 'forbidden'): void {
  try {
    patchAccountHealth(accountId, (h) => ({ ...h, usersAccess: { status, at: Date.now() } }));
  } catch (e) {
    log.error('usersAccess write failed', { storeAccountId: accountId, error: e });
  }
}

async function runAccountActionBody<S extends Store, T>(spec: AccountActionSpec<S, T>): Promise<T> {
  const base: AuditStart = {
    actor: spec.actor,
    action: spec.action,
    target: typeof spec.target === 'string' ? spec.target : 'Unknown store account',
    store: spec.store,
    storeAppId: null,
    productId: null,
    ...(spec.params ? { params: spec.params } : {}),
  };

  let ctx: AccountActionContext<S>;
  let start = base;
  let accountId: string | null = null;
  try {
    const account = loadStoreAccount(spec.storeAccountId);
    accountId = account.id;
    if (account.store !== spec.store) throw new GuardError(`This is not a ${spec.store} account`);
    start = {
      ...base,
      target: typeof spec.target === 'string' ? spec.target : spec.target(account),
      storeAccountId: account.id,
    };
    assertAdmin(spec.actor);
    // Safe: the store check above guarantees the registry returns the adapter type that S names.
    const store = (account.store === 'apple' ? registry.apple(account) : registry.google(account)) as StoreFor<S>;
    ctx = { account, store };
    await spec.check(ctx);
  } catch (e) {
    recordAudit(start, { outcome: 'error', ...describeRefusal(e) });
    if (accountId && isStoreError(e) && e.toJSON().kind === 'permission') writeUsersAccess(accountId, 'forbidden');
    throw e;
  }

  try {
    const result = await withAudit(start, (onProgress) => spec.run({ ...ctx, onProgress }));
    writeUsersAccess(ctx.account.id, 'ok');
    return result;
  } catch (e) {
    if (isStoreError(e) && e.toJSON().kind === 'permission') writeUsersAccess(ctx.account.id, 'forbidden');
    throw e;
  }
}
