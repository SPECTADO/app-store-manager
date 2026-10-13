import { afterEach, describe, expect, it, vi } from 'vitest';
import { runtime } from '@/lib/runtime';
import { StoreError } from '@/lib/stores/errors';
import { EDIT_LOCK_BUSY_MESSAGE, EDIT_LOCK_TIMEOUT_MS, isEditLockHeld, withEditLock } from './edit-lock';

function deferred() {
  let resolve!: () => void; // assigned synchronously by the Promise executor
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('edit lock (store-adapter.md §2.1)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('serializes one account in FIFO order', async () => {
    const order: string[] = [];
    const gate = deferred();
    const first = withEditLock('acc-1', async () => {
      order.push('1:start');
      await gate.promise;
      order.push('1:end');
    });
    const second = withEditLock('acc-1', async () => void order.push('2'));
    const third = withEditLock('acc-1', async () => void order.push('3'));
    await flush();
    expect(order).toEqual(['1:start']);
    expect(isEditLockHeld('acc-1')).toBe(true);
    gate.resolve();
    await Promise.all([first, second, third]);
    expect(order).toEqual(['1:start', '1:end', '2', '3']);
    expect(isEditLockHeld('acc-1')).toBe(false);
    expect(runtime().editLocks.size).toBe(0);
  });

  it('runs different accounts in parallel', async () => {
    const gate = deferred();
    const order: string[] = [];
    const a = withEditLock('acc-a', async () => {
      order.push('a:start');
      await gate.promise;
      order.push('a:end');
    });
    const b = withEditLock('acc-b', async () => void order.push('b'));
    await b;
    expect(order).toEqual(['a:start', 'b']);
    gate.resolve();
    await a;
  });

  it('releases the lock when fn throws', async () => {
    await expect(withEditLock('acc-1', async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(isEditLockHeld('acc-1')).toBe(false);
    await expect(withEditLock('acc-1', async () => 'ok')).resolves.toBe('ok');
  });

  it('times out after 60 s with a transient "busy" StoreError and leaves the queue intact', async () => {
    vi.useFakeTimers();
    const gate = deferred();
    const holder = withEditLock('acc-1', () => gate.promise);
    const waiter = withEditLock('acc-1', async () => 'never', { op: 'readAppState' });
    const settled = waiter.then(
      () => null,
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(EDIT_LOCK_TIMEOUT_MS - 1);
    expect(runtime().editLocks.get('acc-1')?.waiters).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const e = await settled;
    expect(e).toBeInstanceOf(StoreError);
    expect(e).toMatchObject({ kind: 'transient', store: 'google', op: 'readAppState', message: EDIT_LOCK_BUSY_MESSAGE });
    expect(runtime().editLocks.get('acc-1')?.waiters).toHaveLength(0);

    gate.resolve();
    await holder;
    expect(isEditLockHeld('acc-1')).toBe(false);
  });

  it('two module instances (as the instrumentation bundle would load) share one lock via the runtime', async () => {
    vi.resetModules();
    const a = await import('./edit-lock');
    vi.resetModules();
    const b = await import('./edit-lock');
    expect(a).not.toBe(b);

    const order: string[] = [];
    const gate = deferred();
    const first = a.withEditLock('acc-1', async () => {
      order.push('a:start');
      await gate.promise;
      order.push('a:end');
    });
    const second = b.withEditLock('acc-1', async () => void order.push('b'));
    await flush();
    expect(order).toEqual(['a:start']);
    expect(b.isEditLockHeld('acc-1')).toBe(true);
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['a:start', 'a:end', 'b']);
  });
});
