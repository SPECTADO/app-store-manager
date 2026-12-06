import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { products, snapshots, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAccountRow, StoreAppRow } from '@/db/schema';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import { runtime } from '@/lib/runtime';
import { StoreError } from '@/lib/stores/errors';
import { registry } from '@/lib/stores/registry';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { createMockWorld, injectFault } from '@/lib/stores/mock/world';
import { withEditLock } from '@/lib/stores/google/edit-lock';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';
import type { FakeClock } from '@/test/fake-clock';
import { patchAccountHealth } from './account-health';
import { MANUAL_THROTTLE_MS, refreshApp } from './sync-app';

let database: AppDb;
let clock: FakeClock;
let apple: { app: StoreAppRow; account: StoreAccountRow };
let google: { app: StoreAppRow; account: StoreAccountRow };
let scanner: { app: StoreAppRow; account: StoreAccountRow };

function addApp(store: 'apple' | 'google', ref: string, productName: string, accountId?: string) {
  const creds = mockCredentials();
  const id = accountId ?? crypto.randomUUID();
  const existing = database.select().from(storeAccounts).where(eq(storeAccounts.id, id)).get();
  const account =
    existing ??
    database
      .insert(storeAccounts)
      .values({
        id,
        store,
        label: `${store} account ${id.slice(0, 4)}`,
        keyIdentity: store === 'apple' ? creds.apple.keyId : creds.google.clientEmail,
        issuerId: store === 'apple' ? creds.apple.issuerId : null,
        secretEnc: encryptSecret(
          store === 'apple' ? JSON.stringify({ p8: creds.apple.p8 }) : creds.google.serviceAccountJson,
          accountSecretAad(id),
        ),
        secretUpdatedAt: new Date(clock.now()),
      })
      .returning()
      .get();
  const product = database.insert(products).values({ name: productName }).returning().get();
  const app = database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store, storeRef: ref, name: productName })
    .returning()
    .get();
  return { app, account };
}

const snap = (id: string) => database.select().from(snapshots).where(eq(snapshots.storeAppId, id)).get();
const account = (id: string) => database.select().from(storeAccounts).where(eq(storeAccounts.id, id)).get();

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  database = createTestDb();
  clock = createFakeClock();
  createMockWorld(undefined, { clock: clock.now });
  apple = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets');
  google = addApp('google', FIXTURE_IDS.google.tickets, 'Tickets G');
  scanner = addApp('google', FIXTURE_IDS.google.scanner, 'Scanner G', google.account.id);
});

describe('refreshApp', () => {
  it('writes an ok snapshot and updates the account health', async () => {
    clock.advance(1000);
    const row = await refreshApp(apple.app.id, 'schedule', { now: clock.now });
    expect(row).toMatchObject({ status: 'ok', error: null, schemaVersion: 2 });
    expect(row?.data?.store).toBe('apple');
    expect(row?.data?.storeAppId).toBe(apple.app.id);
    expect(row?.dataFetchedAt?.getTime()).toBe(clock.now());
    expect(row?.attention).toBe(row?.data?.entries.filter((e) => e.bucket === 'needs_action' || e.bucket === 'rejected').length);
    const health = account(apple.account.id)?.health;
    expect(health?.lastOkAt).toBe(clock.now());
    expect(health?.rateLimit).toMatchObject({ limit: 3500, remaining: 3500, at: clock.now() });
  });

  it('returns null for an unknown app', async () => {
    expect(await refreshApp('nope', 'manual')).toBeNull();
  });

  it('keeps the data when a later read fails, and records the error', async () => {
    const ok = await refreshApp(google.app.id, 'schedule', { now: clock.now });
    clock.advance(60_000);
    injectFault(createMockWorld(undefined, { clock: clock.now }), { op: 'readAppState', kind: 'transient', times: 1 });
    // a fresh world has the seed state again, so assert on the stored row, not on the world
    const failed = await refreshApp(google.app.id, 'schedule', { now: clock.now });
    expect(failed?.status).toBe('error');
    expect(failed?.error).toMatchObject({ kind: 'transient', store: 'google', at: clock.now() });
    expect(failed?.data).toEqual(ok?.data);
    expect(failed?.dataFetchedAt).toEqual(ok?.dataFetchedAt);
    expect(failed?.attemptedAt.getTime()).toBe(clock.now());
    expect(account(google.account.id)?.health.lastError).toBeUndefined();
  });

  it('an error without any earlier data creates an error row with null data', async () => {
    injectFault(createMockWorld(undefined, { clock: clock.now }), { op: 'readAppState', kind: 'permission', times: 1 });
    const row = await refreshApp(apple.app.id, 'schedule', { now: clock.now });
    expect(row).toMatchObject({ status: 'error', data: null, dataFetchedAt: null });
  });

  it('auth/permission errors set account lastError, and the next success clears it', async () => {
    const world = createMockWorld(undefined, { clock: clock.now });
    injectFault(world, { op: 'readAppState', kind: 'auth', times: 1 });
    await refreshApp(apple.app.id, 'schedule', { now: clock.now });
    expect(account(apple.account.id)?.health.lastError).toMatchObject({ kind: 'auth' });
    await refreshApp(apple.app.id, 'schedule', { now: clock.now });
    expect(account(apple.account.id)?.health.lastError).toBeUndefined();
  });

  it('records a non-store failure as kind unknown', async () => {
    vi.spyOn(registry.apple(apple.account), 'readAppState').mockRejectedValue(new Error('boom'));
    const row = await refreshApp(apple.app.id, 'schedule');
    expect(row?.status).toBe('error');
    expect(row?.error).toMatchObject({ kind: 'unknown', message: 'boom', op: 'sync' });
  });

  it('turns a broken stored secret into an auth error on the snapshot', async () => {
    database.update(storeAccounts).set({ secretEnc: 'garbage' }).where(eq(storeAccounts.id, apple.account.id)).run();
    const row = await refreshApp(apple.app.id, 'schedule');
    expect(row?.error).toMatchObject({ kind: 'auth', op: 'registry' });
  });

  it('infers managedPublishing=on from an APPROVED_NOT_PUBLISHED release (once)', async () => {
    expect(scanner.app.managedPublishing).toBe('unknown');
    await refreshApp(scanner.app.id, 'schedule');
    const get = (id: string) => database.select().from(storeApps).where(eq(storeApps.id, id)).get()?.managedPublishing;
    expect(get(scanner.app.id)).toBe('on');
    await refreshApp(google.app.id, 'schedule');
    expect(get(google.app.id)).toBe('unknown');
  });

  it('carries Google version labels forward from the previous snapshot', async () => {
    const first = await refreshApp(google.app.id, 'schedule');
    const labels = first?.data?.google?.versionLabels ?? {};
    expect(Object.keys(labels).length).toBeGreaterThan(0);
    const second = await refreshApp(google.app.id, 'action');
    expect(second?.data?.google?.versionLabels).toMatchObject(labels);
  });
});

describe('account health is patched, not overwritten (design v2-rework §4.2)', () => {
  /** Holds the store read until `release()`, so another health writer can run in between. */
  function holdRead(store: ReturnType<typeof registry.apple>, fail?: unknown) {
    const real = store.readAppState.bind(store);
    const gate = deferred<void>();
    vi.spyOn(store, 'readAppState').mockImplementation(async (id) => {
      await gate.promise;
      if (fail) throw fail;
      return real(id);
    });
    return gate;
  }

  it('a usersAccess written during a sync survives the ok health write', async () => {
    const gate = holdRead(registry.apple(apple.account));
    const run = refreshApp(apple.app.id, 'schedule', { now: clock.now });
    await tick();
    patchAccountHealth(apple.account.id, (h) => ({ ...h, usersAccess: { status: 'forbidden', at: 7 } }));
    gate.resolve();
    expect(await run).toMatchObject({ status: 'ok' });
    const health = account(apple.account.id)?.health;
    expect(health?.usersAccess).toEqual({ status: 'forbidden', at: 7 });
    expect(health?.lastOkAt).toBe(clock.now());
  });

  it('a usersAccess written during a sync survives the error health write', async () => {
    const error = new StoreError({ kind: 'permission', store: 'apple', op: 'readAppState', message: 'Forbidden' });
    const gate = holdRead(registry.apple(apple.account), error);
    const run = refreshApp(apple.app.id, 'schedule', { now: clock.now });
    await tick();
    patchAccountHealth(apple.account.id, (h) => ({ ...h, usersAccess: { status: 'ok', at: 9 } }));
    gate.resolve();
    expect(await run).toMatchObject({ status: 'error' });
    const health = account(apple.account.id)?.health;
    expect(health?.usersAccess).toEqual({ status: 'ok', at: 9 });
    expect(health?.lastError).toMatchObject({ kind: 'permission' });
  });
});

describe('in-flight handling', () => {
  function holdReads(store: ReturnType<typeof registry.apple>) {
    const real = store.readAppState.bind(store);
    const gates: { release: () => void; startedAt: number }[] = [];
    let order = 0;
    const spy = vi.spyOn(store, 'readAppState').mockImplementation(async (id) => {
      const gate = deferred<void>();
      gates.push({ release: gate.resolve, startedAt: ++order });
      await gate.promise;
      return real(id);
    });
    return { spy, gates };
  }

  it('schedule joins the read that is already running', async () => {
    const { spy, gates } = holdReads(registry.apple(apple.account));
    const a = refreshApp(apple.app.id, 'schedule');
    const b = refreshApp(apple.app.id, 'schedule');
    await tick();
    expect(spy).toHaveBeenCalledTimes(1);
    gates[0]?.release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toEqual(rb);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(runtime().inflight.size).toBe(0);
  });

  it('actions during a running read trigger exactly one re-run that starts after the first finished', async () => {
    const { spy, gates } = holdReads(registry.apple(apple.account));
    const first = refreshApp(apple.app.id, 'schedule');
    await tick();
    const late1 = refreshApp(apple.app.id, 'action');
    const late2 = refreshApp(apple.app.id, 'manual');
    const late3 = refreshApp(apple.app.id, 'link');
    await tick();
    expect(spy).toHaveBeenCalledTimes(1); // the re-run must not start while the first read is in flight
    gates[0]?.release();
    await first;
    await tick();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(snap(apple.app.id)?.status).toBe('ok'); // the first read was already written
    gates[1]?.release();
    const results = await Promise.all([late1, late2, late3]);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(results[0]).toEqual(results[1]);
    expect(results[1]).toEqual(results[2]);
    expect(runtime().inflight.size).toBe(0);
  });

  it('the inflight map is shared between separately loaded module instances', async () => {
    const { spy, gates } = holdReads(registry.apple(apple.account));
    const first = refreshApp(apple.app.id, 'schedule');
    await tick();
    vi.resetModules();
    const other = await import('./sync-app');
    expect(other.refreshApp).not.toBe(refreshApp);
    const joined = other.refreshApp(apple.app.id, 'schedule');
    await tick();
    expect(spy).toHaveBeenCalledTimes(1);
    gates[0]?.release();
    expect(await joined).toEqual(await first);
  });
});

describe('manual throttle', () => {
  it('returns the stored ok snapshot within 30 s and reads again after', async () => {
    const spy = vi.spyOn(registry.apple(apple.account), 'readAppState');
    const first = await refreshApp(apple.app.id, 'manual', { now: clock.now });
    clock.advance(MANUAL_THROTTLE_MS - 1);
    const throttled = await refreshApp(apple.app.id, 'manual', { now: clock.now });
    expect(throttled).toEqual(first);
    expect(spy).toHaveBeenCalledTimes(1);
    clock.advance(2);
    await refreshApp(apple.app.id, 'manual', { now: clock.now });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('never throttles action or schedule, nor a failed last attempt', async () => {
    const spy = vi.spyOn(registry.apple(apple.account), 'readAppState');
    await refreshApp(apple.app.id, 'schedule', { now: clock.now });
    await refreshApp(apple.app.id, 'action', { now: clock.now });
    expect(spy).toHaveBeenCalledTimes(2);
    injectFault(createMockWorld(undefined, { clock: clock.now }), { op: 'readAppState', kind: 'transient', times: 1 });
    await refreshApp(apple.app.id, 'action', { now: clock.now });
    await refreshApp(apple.app.id, 'manual', { now: clock.now });
    expect(spy).toHaveBeenCalledTimes(4);
  });
});

describe('flow 8: Play edit lock', () => {
  it('a sync of an account waits while a release action holds the lock', async () => {
    const release = deferred<void>();
    const held = withEditLock(google.account.id, () => release.promise);
    let done = false;
    const sync = refreshApp(google.app.id, 'schedule').then((r) => {
      done = true;
      return r;
    });
    await tick();
    await tick();
    expect(done).toBe(false);
    expect(snap(google.app.id)).toBeUndefined();
    release.resolve();
    await held;
    expect((await sync)?.status).toBe('ok');
  });
});

describe('refreshApp while shutting down (sync.md §1)', () => {
  it('starts no new store read for any trigger and returns the stored snapshot', async () => {
    await refreshApp(google.app.id, 'action');
    const stored = snap(google.app.id);
    const spy = vi.spyOn(registry.google(google.account), 'readAppState');
    runtime().stop.abort();
    for (const trigger of ['schedule', 'manual', 'action', 'link'] as const) {
      expect(await refreshApp(google.app.id, trigger)).toEqual(stored);
    }
    expect(spy).not.toHaveBeenCalled();
    expect(runtime().inflight.size).toBe(0);
  });
});
