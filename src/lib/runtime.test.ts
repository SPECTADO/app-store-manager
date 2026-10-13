import { describe, expect, it, vi } from 'vitest';
import type { EditLockState, Runtime } from './runtime';

type RuntimeModule = typeof import('./runtime');

/** Imports a fresh module instance, as the separately bundled instrumentation.ts would get. */
async function freshInstance(): Promise<RuntimeModule> {
  vi.resetModules();
  return import('./runtime');
}

/** Minimal FIFO lock on the runtime map: enough to prove that two module instances serialize on one account. */
async function withLock<T>(rt: () => Runtime, key: string, fn: () => Promise<T>): Promise<T> {
  const locks = rt().editLocks;
  let state: EditLockState | undefined = locks.get(key);
  if (!state) {
    state = { held: false, waiters: [] };
    locks.set(key, state);
  }
  const s = state;
  if (s.held) await new Promise<void>((resolve) => s.waiters.push(resolve));
  s.held = true;
  try {
    return await fn();
  } finally {
    const next = s.waiters.shift();
    if (next) next();
    else s.held = false;
  }
}

describe('runtime seam (ADR-0011)', () => {
  it('two module instances resolve the same runtime object and maps', async () => {
    const a = await freshInstance();
    const b = await freshInstance();
    expect(a).not.toBe(b);
    expect(a.runtime()).toBe(b.runtime());
    expect(a.runtime().editLocks).toBe(b.runtime().editLocks);
    expect(a.runtime().inflight).toBe(b.runtime().inflight);
    expect(a.runtime().scheduler).toBe(b.runtime().scheduler);
    expect(a.runtime().adapterCache).toBe(b.runtime().adapterCache);
    expect(a.runtime().rateLimits).toBe(b.runtime().rateLimits);
  });

  it('state written through one instance is visible through the other (lock map, mock world, scheduler)', async () => {
    const a = await freshInstance();
    const b = await freshInstance();
    a.runtime().editLocks.set('acc-1', { held: true, waiters: [] });
    expect(b.runtime().editLocks.get('acc-1')?.held).toBe(true);

    const world = { seq: 7 } as unknown as NonNullable<Runtime['mockWorld']>;
    a.runtime().mockWorld = world;
    expect(b.runtime().mockWorld).toBe(world);

    b.runtime().scheduler.running = true;
    expect(a.runtime().scheduler.running).toBe(true);
  });

  it('a lock held via one module instance serializes work started via the other', async () => {
    const a = await freshInstance();
    const b = await freshInstance();
    const order: string[] = [];
    let release!: () => void; // assigned synchronously by the Promise executor below
    const gate = new Promise<void>((r) => (release = r));

    const first = withLock(a.runtime, 'acc-1', async () => {
      order.push('a:start');
      await gate;
      order.push('a:end');
    });
    const second = withLock(b.runtime, 'acc-1', async () => {
      order.push('b:start');
    });
    await Promise.resolve();
    expect(order).toEqual(['a:start']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['a:start', 'a:end', 'b:start']);
  });

  it('db() through two module instances returns one handle', async () => {
    vi.resetModules();
    const dbA = await import('@/lib/db');
    vi.resetModules();
    const dbB = await import('@/lib/db');
    expect(dbA).not.toBe(dbB);
    expect(dbA.db()).toBe(dbB.db());
  });

  it('in-flight entries are shared', async () => {
    const a = await freshInstance();
    const b = await freshInstance();
    const promise = Promise.resolve(null);
    a.runtime().inflight.set('app-1', { promise });
    expect(b.runtime().inflight.get('app-1')?.promise).toBe(promise);
  });

  it('resetRuntime replaces every piece of state and closes the previous DB', async () => {
    const { runtime, resetRuntime } = await import('./runtime');
    const { db } = await import('@/lib/db');
    const handle = db();
    runtime().rateLimits.set('email:x', { count: 3, windowStart: 0 });
    const timer = setTimeout(() => undefined, 60_000);
    runtime().timers.add(timer);

    const before = runtime();
    resetRuntime();
    const after = runtime();
    expect(after).not.toBe(before);
    expect(after.rateLimits.size).toBe(0);
    expect(after.db).toBeNull();
    expect(before.timers.size).toBe(0);
    expect(handle.$client.open).toBe(false);
  });

  it('shares the usage-stats status and in-flight map across module instances; reset stops its job and timer', async () => {
    const a = await freshInstance();
    const b = await freshInstance();
    expect(a.runtime().stats).toBe(b.runtime().stats);
    const pending = Promise.resolve(null);
    a.runtime().stats.inflight.set('app-1', pending);
    expect(b.runtime().stats.inflight.get('app-1')).toBe(pending);

    const stop = vi.fn();
    const fired = vi.fn();
    a.runtime().stats.job = { stop } as unknown as NonNullable<Runtime['stats']['job']>;
    const timer = setTimeout(() => fired(), 5);
    a.runtime().stats.catchupTimer = timer;
    b.resetRuntime();
    expect(stop).toHaveBeenCalledOnce();
    await new Promise((r) => setTimeout(r, 20));
    expect(fired).not.toHaveBeenCalled();
    expect(a.runtime().stats).toMatchObject({ enabled: false, running: false, job: null, catchupTimer: null, cycle: null, lastCounts: null });
    expect(a.runtime().stats.inflight.size).toBe(0);
  });

  it('resetRuntime keeps a DB handle passed in init open', async () => {
    const { runtime, resetRuntime } = await import('./runtime');
    const { openDatabase } = await import('@/lib/db');
    const handle = openDatabase(':memory:');
    resetRuntime({ db: handle });
    resetRuntime({ db: handle });
    expect(runtime().db).toBe(handle);
    expect(handle.$client.open).toBe(true);
  });
});
