import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppStatsRow } from '@/db/schema';
import { idleResult } from '@/lib/actions/result';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import type { StatsReason } from '@/lib/domain/stats/types';
import type { Actor } from '@/lib/domain/types';
import { getAccount, setBucketId } from '@/lib/services/accounts';
import { linkGoogleApp } from '@/lib/services/products';
import { getDashboard } from '@/lib/services/queries';
import { getAppStats, refreshStatsManual } from '@/lib/services/stats';
import { FIXTURE_IDS, MOCK_STATS } from '@/lib/stores/mock/fixture';
import { runStats } from '@/lib/sync/stats-job';
import { insertAdmin, insertMember } from '@/test/actors';
import {
  type Accounts,
  type Flow,
  type LinkedProduct,
  auditSince,
  connectAccounts,
  connectSecondGoogle,
  formOf,
  linkProduct,
  redirectOf,
  startFlow,
  storeCalls,
} from './support';

// Flow 10 (docs/design/stats.md §9): the daily usage-stats job over every mock seed, the bucket set-up, the
// ADR-0019 setup POST as the System actor, incremental instance fetches and the manual refresh throttle.
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined), set: vi.fn() }),
  headers: async () => new Headers(),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const { refreshStatsAction } = await import('@/app/(app)/products/[productId]/actions');
const { setBucketIdAction } = await import('@/app/(app)/admin/accounts/actions');

const DAY_MS = 86_400_000;
const A = FIXTURE_IDS.apple;
const G = FIXTURE_IDS.google;

let flow: Flow;
let admin: Actor;
let member: Actor;
let accounts: Accounts;
let google2: string;
let tickets: LinkedProduct;
let scanner: LinkedProduct;
let wallet: LinkedProduct;
let promo: LinkedProduct;
let kiosk: LinkedProduct;
let kioskGoogle: { id: string };
let setupRows: number;

beforeEach(async () => {
  jar.clear();
  flow = startFlow();
  admin = insertAdmin(flow.database, { email: 'admin@acme.example' });
  member = insertMember(flow.database, { email: 'member@acme.example' });
  accounts = await connectAccounts(admin);
  google2 = await connectSecondGoogle(admin);
  tickets = await linkProduct(admin, accounts, 'Tickets', { apple: A.tickets, google: G.tickets });
  scanner = await linkProduct(admin, accounts, 'Scanner', { apple: A.scanner, google: G.scanner });
  wallet = await linkProduct(admin, accounts, 'Wallet', { apple: A.wallet, google: G.wallet });
  promo = await linkProduct(admin, accounts, 'Promo', { apple: A.promo });
  kiosk = await linkProduct(admin, accounts, 'Kiosk', { apple: A.kiosk });
  const linked = await linkGoogleApp(admin, { productId: kiosk.productId, accountId: google2, packageName: G.kiosk, label: 'Kiosk' });
  kioskGoogle = { id: linked.storeAppId };
  setupRows = auditSince(flow.database, 0).length;
});

afterEach(() => {
  vi.useRealTimers();
});

const idOf = (p: LinkedProduct, store: 'apple' | 'google'): string => {
  const app = p[store];
  if (!app) throw new Error(`no ${store} app`);
  return app.id;
};
const stats = (id: string): AppStatsRow => {
  const row = getAppStats(id);
  if (!row) throw new Error(`no stats row for ${id}`);
  return row;
};
const reasons = (row: AppStatsRow): [string, StatsReason | null, StatsReason | null, StatsReason | null] => [
  row.status,
  row.reason,
  row.downloadsReason,
  row.activeReason,
];
const googleAppIds = () => [idOf(tickets, 'google'), idOf(scanner, 'google'), idOf(wallet, 'google'), kioskGoogle.id];
/** instance ids the mock downloaded (op 'fetchStats.instance', args [kind, instanceId]) after `since` calls */
const instancesSince = (since: number): string[] =>
  flow.world.calls
    .slice(since)
    .filter((c) => c.store === 'apple' && c.op === 'fetchStats.instance')
    .map((c) => String(c.args[1]));
const signInAs = (actor: Actor) => jar.set(sessionCookieName(), createSession(actor.id).token);

describe('flow 10: usage stats', () => {
  it('runs the daily job over every seed: buckets, setup POST as System, n/a reasons, incremental instances', async () => {
    const now = flow.clock.now;

    // 1. no bucket yet: every Google app needs setup, with no Play call at all
    const first = await runStats({ now });
    expect(first).toMatchObject({ deferred: 0, skipped: 0 });
    for (const id of googleAppIds()) expect(reasons(stats(id))).toEqual(['needs_setup', 'bucket_missing', 'bucket_missing', 'bucket_missing']);
    expect(storeCalls(flow.world, 'google', 'fetchStats')).toBe(0);

    // 2. the admin pastes account 1's Cloud Storage URI: normalised and audited
    expect(await setBucketId(admin, accounts.google, 'gs://pubsite_prod_rev_01234567890/stats/installs/')).toEqual({
      bucketId: 'pubsite_prod_rev_01234567890',
    });
    expect(getAccount(accounts.google)?.gcsBucketId).toBe('pubsite_prod_rev_01234567890');
    expect(auditSince(flow.database, setupRows).filter((r) => r.action === 'account.bucket_set')).toMatchObject([
      { userId: admin.id, outcome: 'ok', params: { from: null, to: 'pubsite_prod_rev_01234567890' } },
    ]);

    const second = await runStats({ now });
    expect(second.deferred).toBe(0);

    // Apple tickets: both numbers, redownloads as detail, a full 30-day window
    const appleTickets = stats(idOf(tickets, 'apple'));
    expect(reasons(appleTickets)).toEqual(['ok', null, null, null]);
    expect(appleTickets).toMatchObject({ source: 'apple_analytics', downloadsDays: 30, activeDays: 30 });
    expect(appleTickets.downloads30d).toBeGreaterThan(0);
    expect(appleTickets.redownloads30d).toBeGreaterThan(0);
    expect(appleTickets.activeDevices).toBeGreaterThan(0);
    expect(appleTickets.computedAt?.getTime()).toBe(now());

    // Google tickets: overview file → installs and active devices
    const googleTickets = stats(idOf(tickets, 'google'));
    expect(reasons(googleTickets)).toEqual(['ok', null, null, null]);
    expect(googleTickets.source).toBe('play_overview');
    expect(googleTickets.downloads30d).toBeGreaterThan(0);
    expect(googleTickets.activeDevices).toBeGreaterThan(0);
    // a Play stock value covers the past 30 days: no "(n of 30 days)" note, as of the newest installs date
    expect(googleTickets.activeDays).toBe(30);
    expect(googleTickets.activeAsOf).toBe(googleTickets.downloadsAsOf);

    // Google scanner: per-country file only → installs summed, active n/a (country_only), still ok
    const googleScanner = stats(idOf(scanner, 'google'));
    expect(reasons(googleScanner)).toEqual(['ok', null, null, 'country_only']);
    expect(googleScanner).toMatchObject({ source: 'play_country', activeDevices: null, activeDays: 0, activeAsOf: null });
    expect(googleScanner.downloads30d).toBeGreaterThan(0);

    // Google wallet: no export file in any month
    expect(reasons(stats(idOf(wallet, 'google')))).toEqual(['pending', 'no_files', 'no_files', 'no_files']);

    // Apple promo: sessions below Apple's threshold → active n/a, downloads shown
    const applePromo = stats(idOf(promo, 'apple'));
    expect(reasons(applePromo)).toEqual(['ok', null, null, 'below_threshold']);
    expect(applePromo.activeDevices).toBeNull();
    expect(applePromo.downloads30d).toBeGreaterThan(0);

    // Apple scanner: the request was created by the job (as System) and has no instance yet
    expect(stats(idOf(scanner, 'apple'))).toMatchObject({ status: 'pending', reason: 'collecting', downloads30d: null });

    // Apple wallet: the key may not create the request (403) → needs_setup with the Admin-role hint, POSTed once
    const appleWallet = stats(idOf(wallet, 'apple'));
    expect(reasons(appleWallet)).toEqual(['needs_setup', 'admin_required', 'admin_required', 'admin_required']);
    expect(appleWallet.cursor.apple?.setupBlocked).toBeDefined();
    const ensureCalls = flow.world.calls.filter((c) => c.op === 'ensureStatsSetup');
    expect(ensureCalls.filter((c) => c.args[0] === A.wallet)).toHaveLength(1); // run 2 did not POST again

    // Apple kiosk: stopped due to inactivity → recreated (DELETE + POST), collecting
    expect(stats(idOf(kiosk, 'apple'))).toMatchObject({ status: 'pending', reason: 'collecting' });

    // Google kiosk lives on account 2, which has no bucket yet
    expect(reasons(stats(kioskGoogle.id))).toEqual(['needs_setup', 'bucket_missing', 'bucket_missing', 'bucket_missing']);

    // the setup POSTs are audited pending-first as the System actor (ADR-0019)
    const setups = auditSince(flow.database, setupRows).filter((r) => r.action === 'apple.stats.setup');
    expect(setups).toHaveLength(3);
    const setupOf = (id: string) => setups.find((r) => r.storeAppId === id);
    const system = { userId: null, userEmail: 'system (scheduler)', store: 'apple' };
    expect(setupOf(idOf(scanner, 'apple'))).toMatchObject({
      ...system,
      outcome: 'ok',
      target: 'Scanner · Apple usage stats',
      params: { appId: A.scanner, mode: 'create', trigger: 'schedule' },
    });
    expect(setupOf(idOf(kiosk, 'apple'))).toMatchObject({ ...system, outcome: 'ok', params: { mode: 'recreate' } });
    expect(setupOf(idOf(wallet, 'apple'))).toMatchObject({ ...system, outcome: 'error', errorKind: 'permission' });

    // the dashboard reads app_stats only: values, n/a chips and hints
    const callsBeforeRender = flow.world.calls.length;
    const dash = getDashboard(now());
    const cell = (name: string, store: 'apple' | 'google') => dash.find((r) => r.name === name)?.[store]?.stats;
    expect(cell('Tickets', 'apple')).toMatchObject({ status: 'ok', downloads: { label: 'Downloads (30d)' } });
    expect(cell('Tickets', 'apple')?.downloads.value).toMatch(/^\d{1,3}(,\d{3})*$/);
    expect(cell('Tickets', 'apple')?.active.label).toBe('Avg. daily active devices (30d)');
    expect(cell('Tickets', 'google')).toMatchObject({ downloads: { label: 'Installs (30d)' }, active: { label: 'Active devices (30d)' } });
    expect(cell('Scanner', 'google')?.active).toMatchObject({ value: 'n/a', reason: { reason: 'country_only' } });
    expect(cell('Promo', 'apple')?.active).toMatchObject({ value: 'n/a', reason: { reason: 'below_threshold' } });
    expect(cell('Wallet', 'google')).toMatchObject({ status: 'pending', reason: 'no_files' });
    expect(cell('Wallet', 'apple')).toMatchObject({ status: 'needs_setup', hint: expect.stringContaining('Admin role') });
    expect(cell('Kiosk', 'google')).toMatchObject({ status: 'needs_setup', reason: 'bucket_missing' });
    expect(flow.world.calls.length).toBe(callsBeforeRender);

    // 3. account 2's bucket: the mock refuses 403 / 404 ids; saving a bucket clears the 1 h throttle
    await setBucketId(admin, google2, 'pubsite_prod_rev_403');
    await refreshStatsManual(admin, kioskGoogle.id, now);
    expect(reasons(stats(kioskGoogle.id))).toEqual(['needs_setup', 'bucket_forbidden', 'bucket_forbidden', 'bucket_forbidden']);
    await setBucketId(admin, google2, MOCK_STATS.bucketNotFound);
    await refreshStatsManual(admin, kioskGoogle.id, now);
    expect(reasons(stats(kioskGoogle.id))).toEqual(['needs_setup', 'bucket_not_found', 'bucket_not_found', 'bucket_not_found']);

    // 4. two days later: scanner has data, and only unseen instances are downloaded
    // seen keeps 36 days of processingDates (SEEN_RETENTION_DAYS; Apple keeps instances ~35 days)
    const seenOf = () => stats(idOf(tickets, 'apple')).cursor.apple?.seen ?? {};
    const ticketsSeen = [...Object.keys(seenOf().downloads ?? {}), ...Object.keys(seenOf().sessions ?? {})];
    expect(ticketsSeen).toHaveLength(2 * 37);
    expect(instancesSince(0).filter((id) => id.endsWith('-2026-10-12'))).toHaveLength(2 * 2); // tickets and promo: once each over runs 1 and 2
    const callsBefore = flow.world.calls.length;
    flow.clock.advance(2 * DAY_MS);
    await runStats({ now });
    const ticketsRequest = stats(idOf(tickets, 'apple')).cursor.apple?.requestId ?? '?';
    // ids are r<n>-<requestId>-<processing day>
    const ticketsFetched = instancesSince(callsBefore).filter((id) => id.includes(ticketsRequest));
    expect(ticketsFetched.filter((id) => ticketsSeen.includes(id))).toEqual([]);
    const newDays = ticketsFetched.filter((id) => id.endsWith('-2026-10-13') || id.endsWith('-2026-10-14'));
    expect(newDays).toHaveLength(4); // 2 new days × 2 reports
    // the only other ids are instances older than the seen retention (the mock lists 40 days, Apple keeps ~35)
    expect(ticketsFetched.length - newDays.length).toBeLessThanOrEqual(2);
    expect(Object.keys(seenOf().downloads ?? {})).toEqual(expect.arrayContaining(newDays.filter((id) => id.startsWith('r12-'))));
    const appleScanner = stats(idOf(scanner, 'apple'));
    expect(appleScanner.downloads30d).toBeGreaterThan(0);
    expect(appleScanner.downloadsReason).toBeNull();
    expect(appleScanner.computedAt?.getTime()).toBe(now());
  });

  it('a manual refresh is throttled for an hour; a member refreshes but cannot set a bucket', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(flow.clock.now()); // the actions use Date.now; keep it on the mock world's clock
    const storeAppId = idOf(tickets, 'apple');

    signInAs(member);
    expect(await refreshStatsAction(idleResult, formOf({ storeAppId }))).toEqual({ ok: true, message: 'Stats refreshed' });
    expect(stats(storeAppId)).toMatchObject({ status: 'ok', manualAt: new Date(flow.clock.now()) });

    vi.setSystemTime(flow.clock.now() + 10 * 60_000);
    expect(await refreshStatsAction(idleResult, formOf({ storeAppId }))).toMatchObject({
      ok: false,
      error: { kind: 'guard', message: 'Stats were refreshed 10 min ago; try again in 50 min' },
    });

    // members operate stats but do not configure accounts
    expect(await redirectOf(setBucketIdAction(idleResult, formOf({ accountId: accounts.google, gcsBucketId: 'pubsite_prod_rev_1' })))).toBe(
      '/?denied=admin',
    );
    expect(getAccount(accounts.google)?.gcsBucketId).toBeNull();

    // the admin may; saving the bucket clears the throttle of the account's apps
    signInAs(admin);
    expect(await setBucketIdAction(idleResult, formOf({ accountId: accounts.google, gcsBucketId: 'pubsite_prod_rev_1' }))).toEqual({
      ok: true,
      message: 'Bucket saved: pubsite_prod_rev_1',
    });
    expect(await refreshStatsAction(idleResult, formOf({ storeAppId: idOf(tickets, 'google') }))).toEqual({
      ok: true,
      message: 'Stats refreshed',
    });
    // the Apple app is still throttled (a bucket is a Google setting)
    expect(await refreshStatsAction(idleResult, formOf({ storeAppId }))).toMatchObject({ ok: false, error: { kind: 'guard' } });
  });
});
