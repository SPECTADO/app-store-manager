import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { products, snapshots, storeAccounts, storeApps } from '@/db/schema';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import { runtime } from '@/lib/runtime';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { createMockWorld, injectFault } from '@/lib/stores/mock/world';
import type { MockWorld } from '@/lib/stores/mock/fixture';
import { registry } from '@/lib/stores/registry';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';
import type { FakeClock } from '@/test/fake-clock';
import { APPLE_DEFERRAL_MS, appleBudgetLow, runAll, runCycle } from './run-all';
import { shutdown } from './scheduler';

let database: AppDb;
let clock: FakeClock;
let world: MockWorld;

function addAccount(store: 'apple' | 'google', label: string) {
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  return database
    .insert(storeAccounts)
    .values({
      id,
      store,
      label,
      keyIdentity: `${store === 'apple' ? creds.apple.keyId : creds.google.clientEmail}-${id.slice(0, 6)}`,
      issuerId: store === 'apple' ? creds.apple.issuerId : null,
      secretEnc: encryptSecret(
        store === 'apple' ? JSON.stringify({ p8: creds.apple.p8 }) : creds.google.serviceAccountJson,
        accountSecretAad(id),
      ),
      secretUpdatedAt: new Date(clock.now()),
    })
    .returning()
    .get();
}

function addApp(account: { id: string; store: 'apple' | 'google' }, ref: string, name: string) {
  const product = database.insert(products).values({ name }).returning().get();
  return database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store: account.store, storeRef: ref, name })
    .returning()
    .get();
}

const snap = (id: string) => database.select().from(snapshots).where(eq(snapshots.storeAppId, id)).get();
const health = (id: string) => database.select().from(storeAccounts).where(eq(storeAccounts.id, id)).get()?.health ?? {};
const readCalls = (store: 'apple' | 'google') => world.calls.filter((c) => c.store === store && c.op === 'readAppState').length;
const opts = () => ({ now: clock.now, jitterMs: 0 });

beforeEach(() => {
  database = createTestDb();
  clock = createFakeClock();
  world = createMockWorld(undefined, { clock: clock.now });
});

describe('runAll', () => {
  it('syncs every linked app and counts the results', async () => {
    const a = addAccount('apple', 'Apple A');
    const g = addAccount('google', 'Google A');
    const t = addApp(a, FIXTURE_IDS.apple.tickets, 'Tickets');
    const k = addApp(g, FIXTURE_IDS.google.kiosk, 'Kiosk');
    const counts = await runAll(opts());
    expect(counts).toEqual({ ok: 2, error: 0, deferred: 0 });
    expect(snap(t.id)?.status).toBe('ok');
    expect(snap(k.id)?.status).toBe('ok');
  });

  it('skips accounts without linked apps', async () => {
    addAccount('apple', 'Unused');
    expect(await runAll(opts())).toEqual({ ok: 0, error: 0, deferred: 0 });
    expect(readCalls('apple')).toBe(0);
  });

  it('syncs the apps of one account sequentially, oldest data first', async () => {
    const g = addAccount('google', 'Google A');
    const fresh = addApp(g, FIXTURE_IDS.google.tickets, 'Fresh');
    const stale = addApp(g, FIXTURE_IDS.google.scanner, 'Stale');
    const never = addApp(g, FIXTURE_IDS.google.kiosk, 'Never');
    database.insert(snapshots).values({ storeAppId: fresh.id, schemaVersion: 1, status: 'ok', dataFetchedAt: new Date(2_000_000), attemptedAt: new Date(2_000_000) }).run();
    database.insert(snapshots).values({ storeAppId: stale.id, schemaVersion: 1, status: 'ok', dataFetchedAt: new Date(1_000_000), attemptedAt: new Date(1_000_000) }).run();
    const order: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const adapter = registry.google(g);
    const real = adapter.readAppState.bind(adapter);
    vi.spyOn(adapter, 'readAppState').mockImplementation(async (pkg) => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      order.push(pkg);
      await new Promise((r) => setTimeout(r, 1));
      try {
        return await real(pkg);
      } finally {
        running -= 1;
      }
    });
    await runAll(opts());
    expect(maxRunning).toBe(1);
    expect(order).toEqual([FIXTURE_IDS.google.kiosk, FIXTURE_IDS.google.scanner, FIXTURE_IDS.google.tickets]);
    expect(never.id).toBeTruthy();
  });

  it('runs different accounts in parallel', async () => {
    const accounts = [addAccount('google', 'G1'), addAccount('google', 'G2')];
    addApp(accounts[0]!, FIXTURE_IDS.google.tickets, 'T1');
    addApp(accounts[1]!, FIXTURE_IDS.google.scanner, 'T2');
    let running = 0;
    let maxRunning = 0;
    for (const acc of accounts) {
      const adapter = registry.google(acc);
      const real = adapter.readAppState.bind(adapter);
      vi.spyOn(adapter, 'readAppState').mockImplementation(async (pkg) => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await new Promise((r) => setTimeout(r, 5));
        running -= 1;
        return real(pkg);
      });
    }
    await runAll(opts());
    expect(maxRunning).toBe(2);
  });

  it('applies the start jitter per account', async () => {
    const g = addAccount('google', 'G');
    addApp(g, FIXTURE_IDS.google.tickets, 'T');
    const sleep = vi.fn(async () => {});
    await runAll({ now: clock.now, sleep, random: () => 0.5, jitterMs: 30_000 });
    expect(sleep).toHaveBeenCalledWith(15_000);
  });

  it('auth stops the account: one store call, the remaining apps get the error without any call', async () => {
    const g = addAccount('google', 'Google A');
    const a = addApp(g, FIXTURE_IDS.google.kiosk, 'A');
    const b = addApp(g, FIXTURE_IDS.google.scanner, 'B');
    const c = addApp(g, FIXTURE_IDS.google.tickets, 'C');
    injectFault(world, { op: 'readAppState', kind: 'auth', times: 1 });
    const adapter = registry.google(g);
    const spy = vi.spyOn(adapter, 'readAppState');
    const counts = await runAll(opts());
    expect(spy).toHaveBeenCalledTimes(1);
    expect(counts).toEqual({ ok: 0, error: 3, deferred: 0 });
    for (const app of [a, b, c]) expect(snap(app.id)?.error).toMatchObject({ kind: 'auth', store: 'google' });
    expect(health(g.id).lastError?.kind).toBe('auth');
  });

  it('permission fails only that app; the account continues', async () => {
    const g = addAccount('google', 'Google A');
    const a = addApp(g, FIXTURE_IDS.google.kiosk, 'A');
    const b = addApp(g, FIXTURE_IDS.google.scanner, 'B');
    injectFault(world, { op: 'readAppState', kind: 'permission', times: 1 });
    const counts = await runAll(opts());
    expect(counts).toEqual({ ok: 1, error: 1, deferred: 0 });
    const statuses = [snap(a.id)?.status, snap(b.id)?.status].sort();
    expect(statuses).toEqual(['error', 'ok']);
    expect(readCalls('google')).toBe(2);
  });

  it('an Apple 429 defers the account for 15 minutes and stops it', async () => {
    const a = addAccount('apple', 'Apple A');
    const t = addApp(a, FIXTURE_IDS.apple.tickets, 'Tickets');
    const s = addApp(a, FIXTURE_IDS.apple.scanner, 'Scanner');
    injectFault(world, { op: 'readAppState', kind: 'rate_limited', times: 1 });
    const counts = await runAll(opts());
    expect(counts).toEqual({ ok: 0, error: 1, deferred: 1 });
    expect(health(a.id).deferredUntil).toBe(clock.now() + APPLE_DEFERRAL_MS);
    expect(readCalls('apple')).toBe(1);
    expect([snap(t.id), snap(s.id)].filter(Boolean)).toHaveLength(1);

    // still deferred: no store call, apps counted as deferred
    clock.advance(5 * 60_000);
    expect(await runAll(opts())).toEqual({ ok: 0, error: 0, deferred: 2 });
    expect(readCalls('apple')).toBe(1);

    // after the deferral the account syncs again
    clock.advance(11 * 60_000);
    expect(await runAll(opts())).toEqual({ ok: 2, error: 0, deferred: 0 });
  });

  it('a Google rate limit is only an app error (http already backed off)', async () => {
    const g = addAccount('google', 'Google A');
    addApp(g, FIXTURE_IDS.google.kiosk, 'A');
    addApp(g, FIXTURE_IDS.google.scanner, 'B');
    injectFault(world, { op: 'readAppState', kind: 'rate_limited', times: 1 });
    expect(await runAll(opts())).toEqual({ ok: 1, error: 1, deferred: 0 });
    expect(health(g.id).deferredUntil).toBeUndefined();
  });

  it('defers an Apple account whose observed budget is nearly spent', async () => {
    const a = addAccount('apple', 'Apple A');
    addApp(a, FIXTURE_IDS.apple.tickets, 'Tickets');
    addApp(a, FIXTURE_IDS.apple.scanner, 'Scanner');
    const at = clock.now() - 10 * 60_000;
    database.update(storeAccounts).set({ health: { rateLimit: { limit: 3500, remaining: 100, at } } }).where(eq(storeAccounts.id, a.id)).run();
    expect(await runAll(opts())).toEqual({ ok: 0, error: 0, deferred: 2 });
    expect(health(a.id).deferredUntil).toBe(at + 60 * 60_000);
    expect(readCalls('apple')).toBe(0);
  });

  it('appleBudgetLow: threshold max(50, 5 %), only for observations under 60 min old', () => {
    const now = 10_000_000;
    const rl = (remaining: number, at: number) => ({ rateLimit: { limit: 3500, remaining, at } });
    expect(appleBudgetLow(rl(174, now - 1000), now)).toBe(true);
    expect(appleBudgetLow(rl(175, now - 1000), now)).toBe(false);
    expect(appleBudgetLow(rl(10, now - 61 * 60_000), now)).toBe(false);
    expect(appleBudgetLow({}, now)).toBe(false);
    expect(appleBudgetLow({ rateLimit: { limit: 600, remaining: 49, at: now } }, now)).toBe(true);
    expect(appleBudgetLow({ rateLimit: { limit: 600, remaining: 50, at: now } }, now)).toBe(false);
  });

  it('one failing account never stops the others', async () => {
    const a = addAccount('apple', 'Apple A');
    const g = addAccount('google', 'Google A');
    addApp(a, FIXTURE_IDS.apple.tickets, 'Tickets');
    const k = addApp(g, FIXTURE_IDS.google.kiosk, 'Kiosk');
    vi.spyOn(registry.apple(a), 'readAppState').mockRejectedValue(new Error('boom'));
    const counts = await runAll(opts());
    expect(counts).toEqual({ ok: 1, error: 1, deferred: 0 });
    expect(snap(k.id)?.status).toBe('ok');
  });
});

describe('runCycle', () => {
  it('records the status on the runtime and refuses to overlap itself', async () => {
    const g = addAccount('google', 'Google A');
    addApp(g, FIXTURE_IDS.google.kiosk, 'A');
    const first = runCycle(opts());
    expect(runtime().scheduler.running).toBe(true);
    expect(await runCycle(opts())).toBeNull();
    expect(await first).toEqual({ ok: 1, error: 0, deferred: 0 });
    const s = runtime().scheduler;
    expect(s).toMatchObject({ running: false, lastCounts: { ok: 1, error: 0, deferred: 0 } });
    expect(s.lastStart).toBe(clock.now());
    expect(s.lastDurationMs).toBe(0);
  });
});

describe('shutdown during a cycle (sync.md §1)', () => {
  it('finishes the app being read, starts no further app or store read, and closes the DB after the cycle', async () => {
    const g = addAccount('google', 'Google A');
    addApp(g, FIXTURE_IDS.google.kiosk, 'A');
    addApp(g, FIXTURE_IDS.google.scanner, 'B');
    addApp(g, FIXTURE_IDS.google.tickets, 'C');
    const adapter = registry.google(g);
    const real = adapter.readAppState.bind(adapter);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let started!: () => void;
    const firstStarted = new Promise<void>((r) => {
      started = r;
    });
    const spy = vi.spyOn(adapter, 'readAppState').mockImplementation(async (pkg) => {
      started();
      await gate;
      return real(pkg);
    });
    const rt = runtime();
    const cycle = runCycle(opts());
    await firstStarted;
    const stopping = shutdown(5_000);
    expect(rt.stop.signal.aborted).toBe(true);
    let closed = false;
    void stopping.then(() => {
      closed = true;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(closed).toBe(false); // still waiting for the running read
    release();
    await stopping;
    expect(await cycle).toEqual({ ok: 1, error: 0, deferred: 0 });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(rt.db).toBeNull(); // not reopened by a later app of the cycle
    expect(rt.scheduler.cycle).toBeNull();
  });

  it('wakes the start jitter and starts no cycle once stopping', async () => {
    const g = addAccount('google', 'Google A');
    addApp(g, FIXTURE_IDS.google.kiosk, 'A');
    const spy = vi.spyOn(registry.google(g), 'readAppState');
    const cycle = runCycle({ now: clock.now, random: () => 1, jitterMs: 60_000 });
    const t0 = Date.now();
    await shutdown(5_000);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(await cycle).toEqual({ ok: 0, error: 0, deferred: 0 });
    expect(spy).not.toHaveBeenCalled();
    expect(await runCycle(opts())).toBeNull();
  });
});
