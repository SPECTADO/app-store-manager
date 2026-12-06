import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, products, snapshots, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAccountRow, StoreAppRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';
import { runtime } from '@/lib/runtime';
import { StoreError } from '@/lib/stores/errors';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { createMockWorld, mockWorld } from '@/lib/stores/mock/world';
import { registry } from '@/lib/stores/registry';
import { shutdown } from '@/lib/sync/scheduler';
import { refreshApp } from '@/lib/sync/sync-app';
import { adminActor, insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';
import {
  POST_ACTION_REFRESH_DELAY_MS,
  assertAdmin,
  assertAllowed,
  loadStoreApp,
  runAccountAction,
  runStoreAction,
  runStoreBatch,
  storeFor,
} from './common';

let database: AppDb;
let actor: Actor;
let apple: { app: StoreAppRow; account: StoreAccountRow };
let google: { app: StoreAppRow; account: StoreAccountRow };

function addApp(store: 'apple' | 'google', ref: string, name: string) {
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  const account = database
    .insert(storeAccounts)
    .values({
      id,
      store,
      label: `${store} acc`,
      keyIdentity: store === 'apple' ? creds.apple.keyId : creds.google.clientEmail,
      issuerId: store === 'apple' ? creds.apple.issuerId : null,
      secretEnc: encryptSecret(
        store === 'apple' ? JSON.stringify({ p8: creds.apple.p8 }) : creds.google.serviceAccountJson,
        accountSecretAad(id),
      ),
      secretUpdatedAt: new Date(),
    })
    .returning()
    .get();
  const product = database.insert(products).values({ name }).returning().get();
  const app = database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store, storeRef: ref, name })
    .returning()
    .get();
  return { app, account };
}

const audit = () => database.select().from(auditLog).all();
const snap = (id: string) => database.select().from(snapshots).where(eq(snapshots.storeAppId, id)).get();
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

beforeEach(() => {
  database = createTestDb();
  createMockWorld(undefined, { clock: createFakeClock().now });
  actor = insertMember(database);
  apple = addApp('apple', FIXTURE_IDS.apple.tickets, 'Tickets A');
  google = addApp('google', FIXTURE_IDS.google.tickets, 'Tickets G');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('loadStoreApp / storeFor / assertAllowed', () => {
  it('loads app, account and product', async () => {
    const loaded = await loadStoreApp(apple.app.id);
    expect(loaded.app.id).toBe(apple.app.id);
    expect(loaded.account.id).toBe(apple.account.id);
    expect(loaded.product.name).toBe('Tickets A');
  });

  it('refuses an unknown app with a GuardError', async () => {
    await expect(loadStoreApp('nope')).rejects.toBeInstanceOf(GuardError);
  });

  it('picks the adapter by store', async () => {
    expect('listApps' in storeFor(await loadStoreApp(apple.app.id))).toBe(true);
    expect('verifyPackage' in storeFor(await loadStoreApp(google.app.id))).toBe(true);
  });

  it('assertAllowed throws a GuardError with the given message', () => {
    expect(() => assertAllowed(['a', 'b'], 'a')).not.toThrow();
    expect(() => assertAllowed(['a'], 'b', 'Nope')).toThrowError(new GuardError('Nope'));
    expect(() => assertAllowed([], 'b')).toThrow(GuardError);
  });
});

describe('runStoreAction', () => {
  const baseSpec = () => ({
    actor,
    storeAppId: apple.app.id,
    store: 'apple' as const,
    action: 'apple.tf.build_add' as const,
    target: (l: { product: { name: string } }) => `${l.product.name} · TestFlight`,
    params: { buildId: 'b1', groupId: 'g1', bogus: 'x' },
  });

  it('writes the pending audit row before the adapter runs, finalizes ok and refreshes the snapshot', async () => {
    let during: string | undefined;
    const result = await runStoreAction({
      ...baseSpec(),
      check: async () => {
        expect(audit()).toHaveLength(0); // the guard runs before anything is written
      },
      run: async ({ store, onProgress }) => {
        during = audit()[0]?.outcome;
        expect(snap(apple.app.id)).toBeUndefined();
        await onProgress({ step: 1 });
        expect('listApps' in store).toBe(true);
        return 'done';
      },
    });
    expect(result).toBe('done');
    expect(during).toBe('pending');
    const [row] = audit();
    expect(row).toMatchObject({
      outcome: 'ok',
      userId: actor.id,
      store: 'apple',
      storeAppId: apple.app.id,
      storeAccountId: apple.account.id,
      target: 'Tickets A · TestFlight',
    });
    expect(row?.productId).toBe(apple.app.productId);
    expect(row?.params).toEqual({ buildId: 'b1', groupId: 'g1' });
    expect(snap(apple.app.id)?.status).toBe('ok'); // refreshed right after the action
  });

  it('refreshes again after the 20 s delay', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const spy = vi.spyOn(registry.apple(apple.account), 'readAppState');
    await runStoreAction({ ...baseSpec(), check: async () => undefined, run: async () => 1 });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(runtime().timers.size).toBe(1);
    await vi.advanceTimersByTimeAsync(POST_ACTION_REFRESH_DELAY_MS - 1);
    expect(spy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(runtime().timers.size).toBe(0);
  });

  it('audits a guard refusal as kind guard, makes no store call and does not refresh', async () => {
    const run = vi.fn();
    const spy = vi.spyOn(registry.apple(apple.account), 'readAppState');
    await expect(
      runStoreAction({
        ...baseSpec(),
        check: async () => assertAllowed([], 'x', 'Not in this state'),
        run,
      }),
    ).rejects.toThrow('Not in this state');
    expect(run).not.toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
    expect(runtime().timers.size).toBe(0);
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({
      outcome: 'error',
      errorKind: 'guard',
      errorMessage: 'Not in this state',
      storeAppId: apple.app.id,
      target: 'Tickets A · TestFlight',
    });
    expect(audit()[0]?.userId).toBe(actor.id);
  });

  it('refuses an app of the other store and an unknown app, both audited', async () => {
    const run = vi.fn();
    await expect(
      runStoreAction({ ...baseSpec(), storeAppId: google.app.id, check: async () => undefined, run }),
    ).rejects.toBeInstanceOf(GuardError);
    await expect(
      runStoreAction({ ...baseSpec(), storeAppId: 'nope', target: 'x', check: async () => undefined, run }),
    ).rejects.toThrow('Store app not found');
    expect(run).not.toHaveBeenCalled();
    expect(audit().map((r) => [r.outcome, r.errorKind])).toEqual([
      ['error', 'guard'],
      ['error', 'guard'],
    ]);
    expect(audit()[1]?.storeAppId).toBeNull();
  });

  it('audits a StoreError from the mutation with its kind, rethrows it and still refreshes now and +20 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const spy = vi.spyOn(registry.apple(apple.account), 'readAppState');
    const err = new StoreError({ kind: 'state_conflict', store: 'apple', op: 'x', code: 'STATE_ERROR', details: [{ detail: 'Bad state' }] });
    await expect(
      runStoreAction({ ...baseSpec(), check: async () => undefined, run: async () => Promise.reject(err) }),
    ).rejects.toBe(err);
    expect(audit()[0]).toMatchObject({ outcome: 'error', errorKind: 'state_conflict', errorCode: 'STATE_ERROR' });
    expect(snap(apple.app.id)?.status).toBe('ok');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(runtime().timers.size).toBe(1); // a failed multi-step mutation may have changed the store partly
    await vi.advanceTimersByTimeAsync(POST_ACTION_REFRESH_DELAY_MS + 1);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('a failing post-action refresh neither replaces the result nor the error, and the +20 s refresh is still set', async () => {
    database.$client.exec(`CREATE TRIGGER nosnap BEFORE INSERT ON snapshots BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await expect(refreshApp(apple.app.id, 'action')).rejects.toThrow(/disk full/); // the refresh itself throws
    expect(await runStoreAction({ ...baseSpec(), check: async () => undefined, run: async () => 'done' })).toBe('done');
    expect(runtime().timers.size).toBe(1);
    const err = new StoreError({ kind: 'transient', store: 'apple', op: 'x', message: 'down' });
    await expect(
      runStoreAction({ ...baseSpec(), check: async () => undefined, run: async () => Promise.reject(err) }),
    ).rejects.toBe(err);
    expect(runtime().timers.size).toBe(2);
    expect(audit().map((r) => r.outcome)).toEqual(['ok', 'error']);
  });

  it('audits a StoreError from the fresh read as an error row and makes no mutation', async () => {
    const run = vi.fn();
    const err = new StoreError({ kind: 'transient', store: 'apple', op: 'getReleaseContext', message: 'down' });
    await expect(runStoreAction({ ...baseSpec(), check: async () => Promise.reject(err), run })).rejects.toBe(err);
    expect(run).not.toHaveBeenCalled();
    expect(audit()[0]).toMatchObject({ outcome: 'error', errorKind: 'transient' });
  });

  it('does not call the adapter when the pending row cannot be written', async () => {
    const run = vi.fn();
    database.$client.exec(`CREATE TRIGGER nope BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const spy = vi.spyOn(registry.apple(apple.account), 'readAppState');
    await expect(
      runStoreAction({ ...baseSpec(), check: async () => undefined, run }),
    ).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled(); // nothing ran, so nothing to refresh
    expect(runtime().timers.size).toBe(0);
  });

  it('is registered on runtime().actions until it settles, so shutdown waits for it', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const spy = vi.spyOn(registry.apple(apple.account), 'readAppState');
    const action = runStoreAction({ ...baseSpec(), check: async () => undefined, run: async () => gate.then(() => 'done') });
    expect(runtime().actions.size).toBe(1);
    const rt = runtime();
    let closed = false;
    const stopping = shutdown(5_000).then(() => {
      closed = true;
    });
    await tick();
    expect(closed).toBe(false);
    expect(rt.db).not.toBeNull();
    release();
    expect(await action).toBe('done');
    expect(audit()[0]?.outcome).toBe('ok'); // finalized before the DB was closed
    await stopping;
    expect(rt.actions.size).toBe(0);
    expect(rt.db).toBeNull();
    // shutting down: the post-action refresh made no store read and no +20 s refresh was scheduled
    expect(spy).not.toHaveBeenCalled();
    expect(rt.timers.size).toBe(0);
  });
});

describe('flow 8: an action during an in-flight sync gets a post-mutation snapshot', () => {
  it('re-runs the sync after the mutation so the snapshot is not stale', async () => {
    const store = registry.apple(apple.account);
    const real = store.readAppState.bind(store);
    const gates: (() => void)[] = [];
    vi.spyOn(store, 'readAppState').mockImplementation(async (id) => {
      const state = await real(id); // state is captured NOW; the gate only delays the return
      await new Promise<void>((r) => gates.push(r));
      return state;
    });

    const world = mockWorld();
    const app = world.apple[FIXTURE_IDS.apple.tickets];
    const groupId = FIXTURE_IDS.appleGroups.ticketsQa;
    const build = app?.builds.find(
      (b) => b.processingState === 'VALID' && !b.expired && b.audience !== 'INTERNAL_ONLY' && !b.groupIds.includes(groupId),
    );
    if (!build) throw new Error('fixture has no build to add');

    const sync = refreshApp(apple.app.id, 'schedule');
    await tick();
    expect(gates).toHaveLength(1);

    const action = runStoreAction({
      ...baseSpec(),
      check: async () => undefined,
      run: ({ store: s }) => s.addBuildToGroup(groupId, build.id),
    });
    await tick();
    gates[0]?.(); // the pre-mutation read finishes (its data predates the mutation)
    await sync;
    expect(snap(apple.app.id)?.data?.apple?.builds.find((b) => b.id === build.id)?.groupIds).not.toContain(groupId);
    await tick();
    gates[1]?.(); // the shared re-run reads after the mutation
    await action;
    const after = snap(apple.app.id)?.data?.apple?.builds.find((b) => b.id === build.id);
    expect(after?.groupIds).toContain(groupId);
    expect(audit()[0]).toMatchObject({ outcome: 'ok' });
  });

  function baseSpec() {
    return {
      actor,
      storeAppId: apple.app.id,
      store: 'apple' as const,
      action: 'apple.tf.build_add' as const,
      target: 'Tickets · TestFlight',
    };
  }
});

describe('assertAdmin', () => {
  it('passes an admin and refuses a member with a GuardError', () => {
    expect(() => assertAdmin(adminActor)).not.toThrow();
    expect(() => assertAdmin(actor)).toThrowError(new GuardError('Administrators only'));
  });
});

describe('runStoreBatch', () => {
  const spec = (over: Record<string, unknown> = {}) => ({
    actor,
    storeAppId: apple.app.id,
    store: 'apple' as const,
    action: 'apple.build.expire' as const,
    items: ['a', 'b', 'c'] as readonly string[],
    prepare: async () => ({ bad: 'b' }),
    guard: (item: string, p: { bad: string }) => (item === p.bad ? 'Not allowed' : null),
    target: (item: string) => `build ${item}`,
    params: (item: string) => ({ buildId: item }),
    run: async (item: string) => item.toUpperCase(),
    ...over,
  });

  it('returns per-item results, audits one row per item (refusal as guard) and refreshes once', async () => {
    const prepare = vi.fn(async () => ({ bad: 'b' }));
    const spy = vi.spyOn(registry.apple(apple.account), 'readAppState');
    const results = await runStoreBatch(spec({ prepare }));
    expect(results).toEqual([
      { item: 'a', status: 'ok', value: 'A' },
      { item: 'b', status: 'refused', message: 'Not allowed' },
      { item: 'c', status: 'ok', value: 'C' },
    ]);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(audit().map((r) => [r.target, r.outcome, r.errorKind])).toEqual([
      ['build a', 'ok', null],
      ['build b', 'error', 'guard'],
      ['build c', 'ok', null],
    ]);
    expect(audit()[0]).toMatchObject({ storeAppId: apple.app.id, storeAccountId: apple.account.id, userId: actor.id });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(runtime().timers.size).toBe(1);
  });

  it('writes each pending row before the item runs', async () => {
    const seen: (string | undefined)[] = [];
    await runStoreBatch(
      spec({
        guard: () => null,
        run: async () => {
          seen.push(audit().at(-1)?.outcome);
          return 1;
        },
      }),
    );
    expect(seen).toEqual(['pending', 'pending', 'pending']);
  });

  it('stops after a permission error: the rest is skipped and not audited', async () => {
    const err = new StoreError({ kind: 'permission', store: 'apple', op: 'x', message: 'no' });
    const run = vi.fn(async (item: string) => {
      if (item === 'a') throw err;
      return item;
    });
    const results = await runStoreBatch(spec({ run, guard: () => null }));
    expect(results.map((r) => r.status)).toEqual(['error', 'skipped', 'skipped']);
    expect(results[0]).toMatchObject({ kind: 'permission' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ outcome: 'error', errorKind: 'permission' });
  });

  it('continues after a non-stopping error and reports it', async () => {
    const err = new StoreError({ kind: 'state_conflict', store: 'apple', op: 'x', message: 'busy' });
    const results = await runStoreBatch(
      spec({ guard: () => null, run: async (item: string) => (item === 'a' ? Promise.reject(err) : item) }),
    );
    expect(results.map((r) => r.status)).toEqual(['error', 'ok', 'ok']);
  });

  it('a GuardError thrown inside run is a refused item, audited as guard, and the batch goes on', async () => {
    const results = await runStoreBatch(
      spec({
        guard: () => null,
        run: async (item: string) => (item === 'a' ? Promise.reject(new GuardError('Changed meanwhile')) : item),
      }),
    );
    expect(results).toEqual([
      { item: 'a', status: 'refused', message: 'Changed meanwhile' },
      { item: 'b', status: 'ok', value: 'b' },
      { item: 'c', status: 'ok', value: 'c' },
    ]);
    expect(audit().map((r) => [r.outcome, r.errorKind])).toEqual([
      ['error', 'guard'],
      ['ok', null],
      ['ok', null],
    ]);
  });

  it('a throwing prepare refuses the whole batch with one audit row and no store write', async () => {
    const run = vi.fn();
    const spy = vi.spyOn(registry.apple(apple.account), 'readAppState');
    await expect(runStoreBatch(spec({ prepare: async () => Promise.reject(new GuardError('No build list')), run }))).rejects.toThrow(
      'No build list',
    );
    expect(run).not.toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ outcome: 'error', errorKind: 'guard', storeAppId: apple.app.id });
  });

  it('does not refresh when every item is refused', async () => {
    const spy = vi.spyOn(registry.apple(apple.account), 'readAppState');
    await runStoreBatch(spec({ guard: () => 'no' }));
    expect(spy).not.toHaveBeenCalled();
    expect(runtime().timers.size).toBe(0);
    expect(audit()).toHaveLength(3);
  });

  it('is refused while a restore runs and registers on runtime().actions', async () => {
    const pending = runStoreBatch(spec());
    expect(runtime().actions.size).toBe(1);
    await pending;
    expect(runtime().actions.size).toBe(0);
    runtime().backup.restoring = true;
    await expect(runStoreBatch(spec())).rejects.toBeInstanceOf(GuardError);
    runtime().backup.restoring = false;
  });
});

describe('runAccountAction', () => {
  let admin: Actor;
  const health = (id: string) => database.select().from(storeAccounts).where(eq(storeAccounts.id, id)).get()?.health;
  const base = () => ({
    actor: admin,
    storeAccountId: apple.account.id,
    store: 'apple' as const,
    action: 'apple.user.invite' as const,
    target: (a: StoreAccountRow) => `${a.label} · users`,
    params: { email: 'x@y.example' },
    check: async () => undefined,
    run: async () => 'done',
  });
  beforeEach(() => {
    admin = insertAdmin(database);
  });

  it('writes the pending row first, finalizes ok, sets usersAccess ok and does not refresh', async () => {
    const spy = vi.spyOn(registry.apple(apple.account), 'readAppState');
    let during: string | undefined;
    const result = await runAccountAction({
      ...base(),
      run: async () => {
        during = audit()[0]?.outcome;
        return 'done';
      },
    });
    expect(result).toBe('done');
    expect(during).toBe('pending');
    expect(audit()[0]).toMatchObject({
      outcome: 'ok',
      userId: admin.id,
      store: 'apple',
      storeAccountId: apple.account.id,
      storeAppId: null,
      productId: null,
      target: 'apple acc · users',
    });
    expect(health(apple.account.id)?.usersAccess?.status).toBe('ok');
    expect(spy).not.toHaveBeenCalled();
    expect(runtime().timers.size).toBe(0);
  });

  it('refuses a non-admin actor, audited as guard, without check or run', async () => {
    const check = vi.fn();
    const run = vi.fn();
    await expect(runAccountAction({ ...base(), actor, check, run })).rejects.toThrow('Administrators only');
    expect(check).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ outcome: 'error', errorKind: 'guard', userId: actor.id, storeAccountId: apple.account.id });
    expect(health(apple.account.id)?.usersAccess).toBeUndefined();
  });

  it('audits an unknown account and a store mismatch as guard', async () => {
    await expect(runAccountAction({ ...base(), storeAccountId: 'nope' })).rejects.toThrow('Store account not found');
    await expect(runAccountAction({ ...base(), storeAccountId: google.account.id })).rejects.toBeInstanceOf(GuardError);
    expect(audit().map((r) => r.errorKind)).toEqual(['guard', 'guard']);
  });

  it('a GuardError from check is audited as guard and leaves usersAccess alone', async () => {
    const run = vi.fn();
    await expect(
      runAccountAction({ ...base(), check: async () => Promise.reject(new GuardError('Last admin')), run }),
    ).rejects.toThrow('Last admin');
    expect(run).not.toHaveBeenCalled();
    expect(audit()[0]).toMatchObject({ outcome: 'error', errorKind: 'guard', errorMessage: 'Last admin' });
    expect(health(apple.account.id)?.usersAccess).toBeUndefined();
  });

  it('a permission StoreError from run sets usersAccess forbidden and is rethrown', async () => {
    const err = new StoreError({ kind: 'permission', store: 'apple', op: 'x', message: 'no' });
    await expect(runAccountAction({ ...base(), run: async () => Promise.reject(err) })).rejects.toBe(err);
    expect(audit()[0]).toMatchObject({ outcome: 'error', errorKind: 'permission' });
    expect(health(apple.account.id)?.usersAccess?.status).toBe('forbidden');
  });

  it('a permission StoreError from check also sets forbidden, preserving other health fields', async () => {
    database.update(storeAccounts).set({ health: { lastOkAt: 5 } }).where(eq(storeAccounts.id, apple.account.id)).run();
    const err = new StoreError({ kind: 'permission', store: 'apple', op: 'x', message: 'no' });
    await expect(runAccountAction({ ...base(), check: async () => Promise.reject(err) })).rejects.toBe(err);
    expect(audit()[0]).toMatchObject({ outcome: 'error', errorKind: 'permission' });
    expect(health(apple.account.id)).toMatchObject({ lastOkAt: 5, usersAccess: { status: 'forbidden' } });
  });

  it('a non-permission error does not touch usersAccess', async () => {
    const err = new StoreError({ kind: 'transient', store: 'apple', op: 'x', message: 'down' });
    await expect(runAccountAction({ ...base(), run: async () => Promise.reject(err) })).rejects.toBe(err);
    expect(health(apple.account.id)?.usersAccess).toBeUndefined();
  });

  it('is refused during a restore and registered on runtime().actions until it settles', async () => {
    const pending = runAccountAction(base());
    expect(runtime().actions.size).toBe(1);
    await pending;
    expect(runtime().actions.size).toBe(0);
    runtime().backup.restoring = true;
    await expect(runAccountAction(base())).rejects.toBeInstanceOf(GuardError);
    runtime().backup.restoring = false;
    expect(audit()).toHaveLength(1);
  });
});
