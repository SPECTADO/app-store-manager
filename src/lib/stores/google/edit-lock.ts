import { type EditLockState, runtime } from '@/lib/runtime';
import { StoreError } from '@/lib/stores/errors';

/**
 * Per-store-account async FIFO mutex around every Play edit (store-adapter.md §2.1, ADR-0011, ADR-0013).
 * The lock map lives on runtime().editLocks, never in module scope: the scheduler (instrumentation bundle) and
 * server actions (route bundle) load separate copies of this module and must still share one lock.
 */

export const EDIT_LOCK_TIMEOUT_MS = 60_000;
export const EDIT_LOCK_BUSY_MESSAGE = 'Busy: another Play operation is running for this account';

export interface EditLockOptions {
  /** acquire timeout; default 60 s */
  timeoutMs?: number;
  /** adapter method name for the `transient` busy error */
  op?: string;
}

/** Runs `fn` while holding the account's edit lock; released in `finally`, also when `fn` throws. */
export async function withEditLock<T>(accountId: string, fn: () => Promise<T>, opts: EditLockOptions = {}): Promise<T> {
  const state = await acquire(accountId, opts);
  try {
    return await fn();
  } finally {
    release(accountId, state);
  }
}

/** True while some operation holds the account's lock (tests, diagnostics). */
export function isEditLockHeld(accountId: string): boolean {
  return runtime().editLocks.get(accountId)?.held ?? false;
}

function acquire(accountId: string, opts: EditLockOptions): Promise<EditLockState> {
  const locks = runtime().editLocks;
  let state = locks.get(accountId);
  if (!state) {
    state = { held: false, waiters: [] };
    locks.set(accountId, state);
  }
  const s = state;
  if (!s.held) {
    s.held = true;
    return Promise.resolve(s);
  }
  return new Promise<EditLockState>((resolve, reject) => {
    // The releasing holder hands the lock straight to the next waiter (held stays true), which keeps FIFO order.
    const grant = () => {
      clearTimeout(timer);
      resolve(s);
    };
    const timer = setTimeout(() => {
      const i = s.waiters.indexOf(grant);
      if (i >= 0) s.waiters.splice(i, 1);
      reject(
        new StoreError({
          kind: 'transient',
          store: 'google',
          op: opts.op ?? 'editLock',
          message: EDIT_LOCK_BUSY_MESSAGE,
          details: [{ detail: EDIT_LOCK_BUSY_MESSAGE }],
        }),
      );
    }, opts.timeoutMs ?? EDIT_LOCK_TIMEOUT_MS);
    timer.unref?.();
    s.waiters.push(grant);
  });
}

function release(accountId: string, s: EditLockState): void {
  const next = s.waiters.shift();
  if (next) {
    next();
    return;
  }
  s.held = false;
  const locks = runtime().editLocks;
  if (locks.get(accountId) === s) locks.delete(accountId);
}
