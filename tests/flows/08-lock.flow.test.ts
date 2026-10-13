import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type SnapshotRow, storeAccounts } from '@/db/schema';
import type { Actor } from '@/lib/domain/types';
import { getPlayWizard, submitPlayRelease } from '@/lib/services/google-release';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { isEditLockHeld } from '@/lib/stores/google/edit-lock';
import { registry } from '@/lib/stores/registry';
import { refreshApp } from '@/lib/sync/sync-app';
import { insertAdmin, insertMember } from '@/test/actors';
import {
  type EditEvent,
  type Flow,
  type LinkedProduct,
  auditSince,
  connectAccounts,
  editsNeverOverlapped,
  entriesOf,
  linkProduct,
  startFlow,
  trackEdits,
} from './support';

// Flow 8 (testing.md §5): the per-account Play edit lock and the post-mutation re-sync, with the real services.
const PKG = FIXTURE_IDS.google;
let flow: Flow;
let member: Actor;
let tickets: LinkedProduct;
let wallet: LinkedProduct;

beforeEach(async () => {
  flow = startFlow();
  const admin = insertAdmin(flow.database);
  member = insertMember(flow.database);
  const accounts = await connectAccounts(admin);
  // two packages on the same Play account share one lock
  tickets = await linkProduct(admin, accounts, 'Tickets', { google: PKG.tickets });
  wallet = await linkProduct(admin, accounts, 'Wallet', { google: PKG.wallet });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Lets queued work run (one macrotask per round) until `cond` holds; fails instead of hanging. */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await tick();
  }
  throw new Error(`gave up waiting until ${what}`);
}

describe('flow 8: lock and dirty re-run', () => {
  it('syncs started while a release holds the account lock wait for it; no edit is invalidated', async () => {
    const id = tickets.google?.id ?? '';
    const accountId = tickets.google?.storeAccountId ?? '';
    const { expectSuperseded } = await getPlayWizard(id);

    // Start both syncs at the instant the action's promote edit opens (synchronously, from the edit tracker):
    // the action holds the account lock then, whatever the mock's microtask scheduling.
    let syncs: Promise<SnapshotRow | null>[] = [];
    let lockHeldWhenSyncsStarted = false;
    const startSyncsInPromote = (e: EditEvent) => {
      if (e.editId === null || syncs.length > 0 || !flow.world.calls.some((c) => c.op === 'promote')) return;
      lockHeldWhenSyncsStarted = isEditLockHeld(accountId);
      syncs = [refreshApp(id, 'schedule'), refreshApp(wallet.google?.id ?? '', 'schedule')];
    };
    const edits = trackEdits(flow.world, PKG.wallet, trackEdits(flow.world, PKG.tickets, [], startSyncsInPromote));

    await submitPlayRelease(member, id, {
      versionCode: '336',
      mode: 'staged',
      percent: 10,
      expectSuperseded,
      confirm: PKG.tickets,
    });
    expect(syncs).toHaveLength(2);
    expect(lockHeldWhenSyncsStarted).toBe(true);
    const snapshots = await Promise.all(syncs);
    expect(snapshots.map((s) => s?.status)).toEqual(['ok', 'ok']);
    expect(edits.filter((e) => e.editId !== null).map((e) => e.pkg)).toEqual([
      PKG.tickets, // the action's fresh read (guard)
      PKG.tickets, // its promote edit, open when the syncs started
      PKG.tickets, // the tickets sync waited for it
      PKG.wallet, // so did the wallet sync: same account, same lock
      PKG.tickets, // the action's post-mutation re-sync
    ]);
    expect(editsNeverOverlapped(edits)).toBe(true);
    expect(isEditLockHeld(accountId)).toBe(false);

    // the action's re-sync ran after the mutation: the stored snapshot shows the new release in review
    expect(entriesOf(flow.database, id, 'pending_review').map((e) => e.build)).toEqual(['336']);
    expect(auditSince(flow.database, 0).at(-1)).toMatchObject({ action: 'google.release.submit', outcome: 'ok' });
  });

  it('an action during an in-flight sync gets a post-mutation snapshot', async () => {
    const id = tickets.google?.id ?? '';
    const { expectSuperseded } = await getPlayWizard(id);
    const account = flow.database
      .select()
      .from(storeAccounts)
      .where(eq(storeAccounts.id, tickets.google?.storeAccountId ?? ''))
      .get();
    if (!account) throw new Error('no Play account');

    // Gate every store read: the state is read when called (the edit lock is released at once), but the sync
    // only gets it when the test opens the gate, so the scheduled sync is verifiably in flight.
    const store = registry.google(account);
    const real = store.readAppState.bind(store);
    const gates: (() => void)[] = [];
    const reads = vi.spyOn(store, 'readAppState').mockImplementation(async (pkg) => {
      const state = await real(pkg);
      await new Promise<void>((open) => gates.push(open));
      return state;
    });
    const inReview = () => entriesOf(flow.database, id, 'pending_review').map((e) => e.build);
    const submitted = () =>
      auditSince(flow.database, 0).some((a) => a.action === 'google.release.submit' && a.outcome === 'ok');
    expect(inReview()).not.toContain('336');

    const sync = refreshApp(id, 'schedule');
    await until(() => gates.length === 1, 'the scheduled sync has read the store');

    // The release commits while the sync still holds its pre-mutation read; its post-mutation refresh joins
    // the in-flight sync and must not start a second concurrent read of the app.
    const release = submitPlayRelease(member, id, { versionCode: '336', mode: 'full', expectSuperseded, confirm: PKG.tickets });
    await until(submitted, 'the release has been committed');
    expect(gates).toHaveLength(1);

    gates[0]?.(); // the in-flight sync finishes with data that predates the mutation
    expect((await sync)?.status).toBe('ok');
    expect(inReview()).not.toContain('336'); // stale, as expected of that read

    // the action's refresh is one shared re-run that reads the store again after the stale sync finished
    await until(() => gates.length === 2, 'the action re-ran the sync after the mutation');
    gates[1]?.();
    await release;
    expect(inReview()).toEqual(['336']);
    expect(reads).toHaveBeenCalledTimes(2);
  });
});
