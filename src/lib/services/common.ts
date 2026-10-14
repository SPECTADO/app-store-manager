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
import { refreshApp } from '@/lib/sync/sync-app';
import type { AppleStore } from '@/lib/stores/apple/interface';
import { isStoreError, storeErrorMessage } from '@/lib/stores/errors';
import type { ProgressFn } from '@/lib/stores/errors';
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
