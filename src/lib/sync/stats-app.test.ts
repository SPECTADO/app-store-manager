import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { appStats, appStatsDaily, auditLog, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAccountRow, StoreAppRow } from '@/db/schema';
import type { AppDb } from '@/lib/db';
import { APPLE_REPORT_ERROR } from '@/lib/domain/stats/apple-reports';
import { addDays, utcDate } from '@/lib/domain/stats/dates';
import { STATS_OBJECT_NOT_FOUND } from '@/lib/domain/stats/status';
import type { AppleReportKind, StatsDailyRow } from '@/lib/domain/stats/types';
import { runtime } from '@/lib/runtime';
import type { AppleStore } from '@/lib/stores/apple/interface';
import type { AppleStatsInput, AppleStatsRequest, AppleRateLimit } from '@/lib/stores/apple/types';
import { StoreError } from '@/lib/stores/errors';
import type { StoreErrorJson } from '@/lib/stores/errors';
import type { GoogleStore } from '@/lib/stores/google/interface';
import type { PlayStatsInput, PlayStatsMonth } from '@/lib/stores/google/types';
import { adapterCacheKey } from '@/lib/stores/registry';
import { insertAdmin } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';
import type { FakeClock } from '@/test/fake-clock';
import { NO_DATA_AFTER_MS, REPORT_IDS_TTL_MS, readStats, refreshStats, refreshStatsOutcome } from './stats-app';

// Hand-built fake stores (stats.md §10: S3 tests never use the S1/S2 adapters), injected through the registry's
// adapter cache.

interface FakeInstance {
  id: string;
  processingDate: string;
  rows: StatsDailyRow[];
}

interface AppleFake {
  request: AppleStatsRequest | null;
  setup: 'ok' | 'forbidden';
  instances: Record<AppleReportKind, FakeInstance[]>;
  reportError: Partial<Record<AppleReportKind, StoreErrorJson>>;
  findError: StoreError | null;
  fetchError: StoreError | null;
  rateLimit: AppleRateLimit | null;
  calls: string[];
  fetchInputs: AppleStatsInput[];
  /** instance ids returned per fetch */
  delivered: string[][];
  nextRequest: number;
}

function appleFake(over: Partial<AppleFake> = {}): AppleFake {
  return {
    request: { id: 'req-1', stoppedDueToInactivity: false },
    setup: 'ok',
    instances: { downloads: [], sessions: [] },
    reportError: {},
    findError: null,
    fetchError: null,
    rateLimit: null,
    calls: [],
    fetchInputs: [],
    delivered: [],
    nextRequest: 2,
    ...over,
  };
}

function appleStore(w: AppleFake): AppleStore {
  const store = {
    listApps: async () => [],
    async findStatsRequest(appId: string) {
      w.calls.push(`find:${appId}`);
      if (w.findError) throw w.findError;
      return w.request ? { ...w.request } : null;
    },
    // a property, not a method: only sync/stats-app.ts may contain the call text (grep guard, ADR-0019)
    ensureStatsSetup: async (appId: string, existing: AppleStatsRequest | null) => {
      w.calls.push(`setup:${appId}:${existing?.id ?? 'none'}`);
      if (w.setup === 'forbidden') {
        throw new StoreError({
          kind: 'permission',
          store: 'apple',
          op: 'ensureStatsSetup',
          httpStatus: 403,
          code: 'FORBIDDEN_ERROR',
          details: [{ code: 'FORBIDDEN_ERROR', detail: 'The API key in use does not allow this request' }],
        });
      }
      w.request = { id: `req-${w.nextRequest++}`, stoppedDueToInactivity: false };
      return { ...w.request };
    },
    async fetchStats(input: AppleStatsInput) {
      w.calls.push('fetch');
      w.fetchInputs.push(structuredClone(input));
      if (w.fetchError) throw w.fetchError;
      const delivered: string[] = [];
      const report = (kind: AppleReportKind) => {
        const error = w.reportError[kind];
        if (error) return { error };
        const unseen = w.instances[kind]
          .filter((i) => !(i.id in (input.seen[kind] ?? {})))
          .sort((a, b) => a.processingDate.localeCompare(b.processingDate) || a.id.localeCompare(b.id));
        delivered.push(...unseen.map((i) => i.id));
        return {
          reportId: input.reportIds[kind] ?? `r-${kind}-${input.requestId}`,
          rows: unseen.flatMap((i) => i.rows),
          processed: unseen.map((i) => ({ id: i.id, processingDate: i.processingDate })),
        };
      };
      const reports = { downloads: report('downloads'), sessions: report('sessions') };
      w.delivered.push(delivered);
      return { reports, rateLimit: w.rateLimit };
    },
  };
  return store as unknown as AppleStore;
}

interface GoogleFake {
  months: Record<string, { file: 'overview' | 'country'; generation: string; rows: StatsDailyRow[] }>;
  error: StoreError | null;
  calls: PlayStatsInput[];
}

function googleStore(w: GoogleFake): GoogleStore {
  const store = {
    verifyPackage: async () => undefined,
    async fetchStats(input: PlayStatsInput) {
      w.calls.push(structuredClone(input));
      if (w.error) throw w.error;
      const months: PlayStatsMonth[] = input.months.map((month) => {
        const m = w.months[month];
        if (!m) return { month, object: null, file: null, generation: null, changed: false, rows: [] };
        const object = `stats/installs/installs_${input.pkg}_${month}_${m.file}.csv`;
        const changed = input.known?.[month]?.generation !== m.generation;
        return { month, object, file: m.file, generation: m.generation, changed, rows: changed ? m.rows : [] };
      });
      return { months };
    },
  };
  return store as unknown as GoogleStore;
}

// ── DB fixtures ────────────────────────────────────────────────────────────────────────────────────────────

let database: AppDb;
let clock: FakeClock;

function addAccount(store: 'apple' | 'google', over: Partial<StoreAccountRow> = {}): StoreAccountRow {
  return database
    .insert(storeAccounts)
    .values({
      store,
      label: `${store}-${crypto.randomUUID().slice(0, 6)}`,
      keyIdentity: crypto.randomUUID(),
      issuerId: store === 'apple' ? crypto.randomUUID() : null,
      secretEnc: 'unused: the fake store is injected',
      secretUpdatedAt: new Date(clock.now()),
      ...over,
    })
    .returning()
    .get();
}

function addApp(account: StoreAccountRow, ref: string, name = 'Tickets'): StoreAppRow {
  const product = database.insert(products).values({ name: `${name}-${crypto.randomUUID().slice(0, 4)}` }).returning().get();
  return database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store: account.store, storeRef: ref, name })
    .returning()
    .get();
}

function inject(account: StoreAccountRow, store: AppleStore | GoogleStore): void {
  runtime().adapterCache.set(adapterCacheKey(account), store);
}

const daily = (appId: string) =>
  database.select().from(appStatsDaily).where(eq(appStatsDaily.storeAppId, appId)).orderBy(appStatsDaily.date).all();
const dailyValue = (appId: string, metric: StatsDailyRow['metric'], date: string) =>
  database
    .select()
    .from(appStatsDaily)
    .where(and(eq(appStatsDaily.storeAppId, appId), eq(appStatsDaily.metric, metric), eq(appStatsDaily.date, date)))
    .get()?.value;
const audits = () => database.select().from(auditLog).all();

/** Apple instance processed on `pd` holding pd−2 (final) and pd−1 (provisional), all three metrics. */
function appleInstances(fromPd: string, toPd: string, value = (date: string) => Number(date.slice(8, 10))) {
  const downloads: FakeInstance[] = [];
  const sessions: FakeInstance[] = [];
  for (let pd = fromPd; pd <= toPd; pd = addDays(pd, 1)) {
    const dates = [addDays(pd, -2), addDays(pd, -1)];
    downloads.push({
      id: `dl-${pd}`,
      processingDate: pd,
      rows: dates.flatMap((date) => [
        { metric: 'apple_first_time_downloads' as const, date, value: value(date), processingDate: pd, source: 'apple_analytics' as const },
        { metric: 'apple_redownloads' as const, date, value: 1, processingDate: pd, source: 'apple_analytics' as const },
      ]),
    });
    sessions.push({
      id: `ss-${pd}`,
      processingDate: pd,
      rows: dates.map((date) => ({ metric: 'apple_active_devices' as const, date, value: 10, processingDate: pd, source: 'apple_analytics' as const })),
    });
  }
  return { downloads, sessions };
}

beforeEach(() => {
  database = createTestDb();
  clock = createFakeClock('2026-10-12T04:30:00Z');
});

// ── Apple ──────────────────────────────────────────────────────────────────────────────────────────────────

describe('refreshStats: Apple', () => {
  it('computes the numbers from an existing request and records the cursor', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({ instances: appleInstances('2026-09-01', '2026-10-11'), rateLimit: { limit: 3600, remaining: 3000 } });
    inject(account, appleStore(w));
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.calls).toEqual(['find:1500000001', 'fetch']);
    expect(row).toMatchObject({
      status: 'ok',
      reason: null,
      downloadsReason: null,
      activeReason: null,
      source: 'apple_analytics',
      downloadsAsOf: '2026-10-09', // maxPD 10-11 − 2 (the instance of 10-12 is not out at 04:30)
      downloadsDays: 30,
      activeAsOf: '2026-10-06',
      activeDevices: 10,
      activeDays: 30,
      redownloads30d: 30,
      error: null,
    });
    // Σ day-of-month over 09-10..10-09
    const expected = [...Array(30).keys()].map((i) => Number(addDays('2026-09-10', i).slice(8, 10))).reduce((a, b) => a + b, 0);
    expect(row?.downloads30d).toBe(expected);
    expect(row?.computedAt?.getTime()).toBe(clock.now());
    expect(row?.cursor.apple).toMatchObject({
      requestId: 'req-1',
      reportIds: { downloads: 'r-downloads-req-1', sessions: 'r-sessions-req-1' },
      reportsResolvedAt: clock.now(),
    });
    // seen keeps instances processed in the last 36 days only
    const seen = row?.cursor.apple?.seen?.downloads ?? {};
    expect(Object.values(seen).every((pd) => pd >= addDays(utcDate(clock.now()), -36))).toBe(true);
    expect(Object.keys(seen)).toContain('dl-2026-10-11');
    expect(Object.keys(seen)).not.toContain('dl-2026-09-01');
    const acc = database.select().from(storeAccounts).where(eq(storeAccounts.id, account.id)).get();
    expect(acc?.health.rateLimit).toEqual({ limit: 3600, remaining: 3000, at: clock.now() });
    expect(audits()).toEqual([]); // reads are not audited
  });

  it('incremental: the second run fetches only unseen instances and passes the cached report ids', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({ instances: appleInstances('2026-10-01', '2026-10-11') });
    inject(account, appleStore(w));
    await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.delivered[0]).toHaveLength(22);
    clock.advance(86_400_000);
    const next = appleInstances('2026-10-12', '2026-10-12');
    w.instances.downloads.push(...next.downloads);
    w.instances.sessions.push(...next.sessions);
    await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.delivered[1]).toEqual(['dl-2026-10-12', 'ss-2026-10-12']);
    expect(w.fetchInputs[1]?.reportIds).toEqual({ downloads: 'r-downloads-req-1', sessions: 'r-sessions-req-1' });
    expect(Object.keys(w.fetchInputs[1]?.seen.downloads ?? {})).toHaveLength(11);
    expect(readStats(app.id)?.downloadsAsOf).toBe('2026-10-10');
  });

  it('re-resolves report ids after 7 days', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({ instances: appleInstances('2026-10-01', '2026-10-11') });
    inject(account, appleStore(w));
    await refreshStats(app.id, 'schedule', { now: clock.now });
    clock.advance(REPORT_IDS_TTL_MS + 1);
    await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.fetchInputs[1]?.reportIds).toEqual({});
    expect(readStats(app.id)?.cursor.apple?.reportsResolvedAt).toBe(clock.now());
  });

  it('latest processingDate wins per date; a re-published instance with the same processingDate replaces', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const row = (date: string, value: number, pd: string): StatsDailyRow => ({
      metric: 'apple_first_time_downloads',
      date,
      value,
      processingDate: pd,
      source: 'apple_analytics',
    });
    const w = appleFake({
      instances: {
        downloads: [
          { id: 'a', processingDate: '2026-10-10', rows: [row('2026-10-09', 90, '2026-10-10')] }, // provisional
          { id: 'b', processingDate: '2026-10-11', rows: [row('2026-10-09', 100, '2026-10-11')] }, // final
        ],
        sessions: [],
      },
    });
    inject(account, appleStore(w));
    await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(dailyValue(app.id, 'apple_first_time_downloads', '2026-10-09')).toBe(100);
    // republish: another instance id with the same processingDate and corrected values
    w.instances.downloads.push({ id: 'c', processingDate: '2026-10-11', rows: [row('2026-10-09', 105, '2026-10-11')] });
    // a late, older instance never overrides
    w.instances.downloads.push({ id: 'd', processingDate: '2026-10-09', rows: [row('2026-10-09', 1, '2026-10-09')] });
    await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(dailyValue(app.id, 'apple_first_time_downloads', '2026-10-09')).toBe(105);
    expect(daily(app.id)).toHaveLength(1);
  });

  it('creates a missing request as the System actor (pending-first audit), then collects', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000002', 'Scanner');
    const w = appleFake({ request: null });
    inject(account, appleStore(w));
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.calls).toEqual(['find:1500000002', 'setup:1500000002:none', 'fetch']);
    expect(row).toMatchObject({ status: 'pending', reason: 'collecting', downloadsReason: 'collecting', activeReason: 'collecting' });
    expect(row?.cursor.apple).toMatchObject({ requestId: 'req-2', requestedAt: clock.now() });
    const [audit] = audits();
    expect(audit).toMatchObject({
      action: 'apple.stats.setup',
      outcome: 'ok',
      userId: null,
      userEmail: 'system (scheduler)',
      store: 'apple',
      storeAppId: app.id,
      storeAccountId: account.id,
      params: { appId: '1500000002', mode: 'create', trigger: 'schedule' },
    });
    expect(audit?.target).toMatch(/· Apple usage stats$/);
  });

  it('collecting turns into no_data_after_72h', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000002');
    const w = appleFake({ request: null });
    inject(account, appleStore(w));
    await refreshStats(app.id, 'schedule', { now: clock.now });
    clock.advance(NO_DATA_AFTER_MS - 60_000);
    expect((await refreshStats(app.id, 'schedule', { now: clock.now }))?.reason).toBe('collecting');
    clock.advance(120_000);
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(row).toMatchObject({ status: 'error', reason: 'no_data_after_72h' });
    expect(w.calls.filter((c) => c.startsWith('setup'))).toHaveLength(1);
  });

  it('recreates a request stopped for inactivity and resets reportIds, reportsResolvedAt and seen', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000005', 'Kiosk');
    const w = appleFake({ instances: appleInstances('2026-10-01', '2026-10-11') });
    inject(account, appleStore(w));
    await refreshStats(app.id, 'schedule', { now: clock.now });
    w.request = { id: 'req-1', stoppedDueToInactivity: true };
    clock.advance(3_600_000);
    const row = await refreshStats(app.id, 'catchup', { now: clock.now });
    expect(w.calls.slice(2)).toEqual(['find:1500000005', 'setup:1500000005:req-1', 'fetch']);
    expect(w.fetchInputs[1]).toMatchObject({ requestId: 'req-2', reportIds: {}, seen: {} });
    expect(row?.cursor.apple?.requestId).toBe('req-2');
    expect(audits()[0]).toMatchObject({ params: { mode: 'recreate', trigger: 'catchup' }, outcome: 'ok' });
    // the stored daily rows are kept: values stay
    expect(row?.status).toBe('ok');
  });

  it('a request replaced outside the tool resets the cursor too', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({ instances: appleInstances('2026-10-01', '2026-10-11') });
    inject(account, appleStore(w));
    await refreshStats(app.id, 'schedule', { now: clock.now });
    w.request = { id: 'req-other', stoppedDueToInactivity: false };
    await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.fetchInputs[1]).toMatchObject({ requestId: 'req-other', reportIds: {}, seen: {} });
    expect(audits()).toEqual([]);
  });

  it('403 on the POST → admin_required + setupBlocked; no scheduled re-POST until the secret changes', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000003', 'Wallet');
    const w = appleFake({ request: null, setup: 'forbidden' });
    inject(account, appleStore(w));
    const first = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(first).toMatchObject({ status: 'needs_setup', reason: 'admin_required', activeReason: 'admin_required' });
    expect(first?.error).toMatchObject({ kind: 'permission', code: 'FORBIDDEN_ERROR' });
    expect(first?.cursor.apple?.setupBlocked).toEqual({ secretUpdatedAt: account.secretUpdatedAt.getTime(), at: clock.now() });
    expect(audits()).toMatchObject([
      { action: 'apple.stats.setup', outcome: 'error', errorKind: 'permission', userEmail: 'system (scheduler)', userId: null },
    ]);

    clock.advance(86_400_000);
    const second = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(second?.reason).toBe('admin_required');
    expect(w.calls.filter((c) => c.startsWith('setup'))).toHaveLength(1);
    expect(audits()).toHaveLength(1);

    // a manual refresh retries, audited as the user
    const user = insertAdmin(database, { email: 'admin@acme.example' });
    await refreshStats(app.id, 'manual', { now: clock.now, actor: user });
    expect(w.calls.filter((c) => c.startsWith('setup'))).toHaveLength(2);
    expect(audits().at(-1)).toMatchObject({ userEmail: 'admin@acme.example', params: { trigger: 'manual' } });

    // a new secret lifts the block: the scheduled run POSTs again (now with an Admin key)
    const newSecret = new Date(clock.now());
    database.update(storeAccounts).set({ secretUpdatedAt: newSecret }).where(eq(storeAccounts.id, account.id)).run();
    w.setup = 'ok';
    inject({ ...account, secretUpdatedAt: newSecret }, appleStore(w));
    const after = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.calls.filter((c) => c.startsWith('setup'))).toHaveLength(3);
    expect(after).toMatchObject({ status: 'pending', reason: 'collecting' });
    expect(after?.cursor.apple?.setupBlocked).toBeUndefined();
  });

  it('find / fetch permission → reporting_role_required; values are kept', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({ instances: appleInstances('2026-10-01', '2026-10-11') });
    inject(account, appleStore(w));
    const ok = await refreshStats(app.id, 'schedule', { now: clock.now });
    w.fetchError = new StoreError({ kind: 'permission', store: 'apple', op: 'fetchStats', httpStatus: 403 });
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(row).toMatchObject({ status: 'needs_setup', reason: 'reporting_role_required', downloads30d: ok?.downloads30d });
    expect(row?.computedAt?.getTime()).toBe(ok?.computedAt?.getTime());
  });

  it('a report error affects only its metric', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({
      instances: appleInstances('2026-10-01', '2026-10-11'),
      reportError: {
        sessions: { kind: 'not_found', store: 'apple', op: 'fetchStats', message: 'no report', code: 'report_not_found', details: [] },
      },
    });
    inject(account, appleStore(w));
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(row).toMatchObject({ status: 'error', reason: 'report_not_found', downloadsReason: null, activeReason: 'report_not_found' });
    expect(row?.downloads30d).toBeGreaterThan(0);
    expect(row?.error).toMatchObject({ code: 'report_not_found' });
    expect(row?.computedAt?.getTime()).toBe(clock.now());
    expect(row?.cursor.apple?.reportIds).toEqual({ downloads: 'r-downloads-req-1' });
  });

  it('a report format error (code REPORT_FORMAT, kind unknown) → that metric format; the other is kept', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const message = 'The App Sessions report has an unexpected format (Unique Devices)';
    const w = appleFake({
      instances: appleInstances('2026-10-01', '2026-10-11'),
      reportError: {
        sessions: { kind: 'unknown', store: 'apple', op: 'fetchStats', message, code: APPLE_REPORT_ERROR.format, details: [] },
      },
    });
    inject(account, appleStore(w));
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(row).toMatchObject({ status: 'error', reason: 'format', downloadsReason: null, activeReason: 'format' });
    expect(row?.downloads30d).toBeGreaterThan(0);
    expect(row?.error).toMatchObject({ code: APPLE_REPORT_ERROR.format });
  });

  it('promo: sessions delivered without rows → active n/a below_threshold, status ok', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000004', 'Promo');
    const inst = appleInstances('2026-10-01', '2026-10-11');
    const w = appleFake({ instances: { downloads: inst.downloads, sessions: inst.sessions.map((s) => ({ ...s, rows: [] })) } });
    inject(account, appleStore(w));
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(row).toMatchObject({ status: 'ok', reason: null, activeReason: 'below_threshold', activeDevices: null });
    expect(row?.downloads30d).toBeGreaterThan(0);
  });

  it('auth: error store_error with stopAccount; rate_limited: nothing written, account deferred', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({ findError: new StoreError({ kind: 'auth', store: 'apple', op: 'findStatsRequest', httpStatus: 401 }) });
    inject(account, appleStore(w));
    const auth = await refreshStatsOutcome(app.id, 'schedule', { now: clock.now });
    expect(auth).toMatchObject({ stopAccount: true, deferred: false, row: { status: 'error', reason: 'store_error' } });

    w.findError = null;
    w.fetchError = new StoreError({ kind: 'rate_limited', store: 'apple', op: 'fetchStats', httpStatus: 429 });
    const before = readStats(app.id);
    const limited = await refreshStatsOutcome(app.id, 'schedule', { now: clock.now });
    expect(limited.deferred).toBe(true);
    expect(readStats(app.id)).toEqual(before);
    const health = database.select().from(storeAccounts).where(eq(storeAccounts.id, account.id)).get()?.health;
    expect(health?.deferredUntil).toBe(clock.now() + 15 * 60_000);
    // while deferred no call is made
    const calls = w.calls.length;
    expect((await refreshStatsOutcome(app.id, 'manual', { now: clock.now })).deferred).toBe(true);
    expect(w.calls).toHaveLength(calls);
  });

  it('a second caller joins the run in flight', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({ instances: appleInstances('2026-10-01', '2026-10-11') });
    inject(account, appleStore(w));
    const [a, b] = await Promise.all([
      refreshStats(app.id, 'schedule', { now: clock.now }),
      refreshStats(app.id, 'manual', { now: clock.now }),
    ]);
    expect(w.calls.filter((c) => c === 'fetch')).toHaveLength(1);
    expect(a).toEqual(b);
    expect(runtime().stats.inflight.size).toBe(0);
  });

  it('after shutdown began no store call is made', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake();
    inject(account, appleStore(w));
    runtime().stop.abort();
    expect(await refreshStats(app.id, 'schedule', { now: clock.now })).toBeNull();
    expect(w.calls).toEqual([]);
  });

  it('returns null for an unknown app', async () => {
    expect(await refreshStats('nope', 'schedule')).toBeNull();
  });
});

describe('refreshStats: Apple cursor, windows and writes', () => {
  it('a window ending weeks ago sums its 30 full dates, older than the last 40 days (app removed from sale)', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    // instances keep coming (maxPD current) but rows stop after 09-20: Apple omits zero rows
    const inst = appleInstances('2026-08-03', '2026-10-11');
    const upTo = (i: FakeInstance) => ({ ...i, rows: i.rows.filter((r) => r.date <= '2026-09-20') });
    const w = appleFake({ instances: { downloads: inst.downloads.map(upTo), sessions: inst.sessions.map(upTo) } });
    inject(account, appleStore(w));
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    // 08-22..09-20: Σ day-of-month = (22..31) + (1..20)
    expect(row).toMatchObject({
      downloadsAsOf: '2026-09-20',
      downloads30d: 265 + 210,
      redownloads30d: 30,
      downloadsDays: 30,
      activeAsOf: '2026-09-20',
      activeDevices: 10,
      activeDays: 30,
    });
  });

  it('a new request id resets everything tied to the old one and restarts the 72 h clock', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({ instances: appleInstances('2026-10-01', '2026-10-11') });
    inject(account, appleStore(w));
    const first = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(first?.cursor.apple).toMatchObject({ requestId: 'req-1', requestedAt: clock.now(), reportsResolvedAt: clock.now() });

    // recreated outside the tool: new instance ids, and the sessions report is not there yet
    clock.advance(3_600_000);
    w.request = { id: 'req-other', stoppedDueToInactivity: false };
    w.instances = { downloads: [{ id: 'dl-new', processingDate: '2026-10-12', rows: [] }], sessions: [] };
    w.reportError.sessions = { kind: 'not_found', store: 'apple', op: 'fetchStats', message: 'no report', code: 'report_not_found', details: [] };
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.fetchInputs[1]).toMatchObject({ requestId: 'req-other', reportIds: {}, seen: {} });
    expect(row?.cursor.apple).toEqual({
      requestId: 'req-other',
      requestedAt: clock.now(),
      reportIds: { downloads: 'r-downloads-req-other' },
      reportsResolvedAt: clock.now(),
      seen: { downloads: { 'dl-new': '2026-10-12' } },
    });
  });

  it('report ids are cached for exactly 7 days', async () => {
    expect(REPORT_IDS_TTL_MS).toBe(7 * 86_400_000);
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({ instances: appleInstances('2026-10-01', '2026-10-11') });
    inject(account, appleStore(w));
    await refreshStats(app.id, 'schedule', { now: clock.now });
    const resolvedAt = clock.now();
    clock.advance(7 * 86_400_000 - 1);
    await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.fetchInputs[1]?.reportIds).toEqual({ downloads: 'r-downloads-req-1', sessions: 'r-sessions-req-1' });
    expect(readStats(app.id)?.cursor.apple?.reportsResolvedAt).toBe(resolvedAt);
  });

  it('a report that is not found drops its cached id, so the next run resolves it by name again', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({ instances: appleInstances('2026-10-01', '2026-10-11') });
    inject(account, appleStore(w));
    await refreshStats(app.id, 'schedule', { now: clock.now });
    w.reportError.sessions = { kind: 'not_found', store: 'apple', op: 'fetchStats', message: 'gone', code: 'report_not_found', details: [] };
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(row?.cursor.apple?.reportIds).toEqual({ downloads: 'r-downloads-req-1' });
    delete w.reportError.sessions;
    await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.fetchInputs[2]?.reportIds).toEqual({ downloads: 'r-downloads-req-1' });
  });

  it('computedAt moves only when a metric is fine; attemptedAt moves on every run', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({ instances: appleInstances('2026-10-01', '2026-10-11') });
    inject(account, appleStore(w));
    const okAt = clock.now();
    await refreshStats(app.id, 'schedule', { now: clock.now });

    // both reports fail (finalState path, not an app-level error): the old numbers keep their time and turn stale
    clock.advance(86_400_000);
    const notFound = { kind: 'not_found' as const, store: 'apple' as const, op: 'fetchStats', message: 'gone', code: 'report_not_found', details: [] };
    w.reportError = { downloads: notFound, sessions: notFound };
    const failed = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(failed).toMatchObject({ status: 'error', reason: 'report_not_found' });
    expect(failed?.computedAt?.getTime()).toBe(okAt);
    expect(failed?.attemptedAt.getTime()).toBe(clock.now());

    // one metric fine again: computedAt moves
    clock.advance(86_400_000);
    w.reportError = { sessions: notFound };
    const partly = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(partly?.computedAt?.getTime()).toBe(clock.now());
  });

  it('rows, cursor, summary and rate limit are one transaction: a failed summary write ingests nothing', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({ instances: appleInstances('2026-10-01', '2026-10-05'), rateLimit: { limit: 3600, remaining: 3000 } });
    inject(account, appleStore(w));
    await refreshStats(app.id, 'schedule', { now: clock.now });
    const rowsBefore = daily(app.id).length;
    const healthOf = () => database.select().from(storeAccounts).where(eq(storeAccounts.id, account.id)).get()?.health;
    const before = healthOf();

    const next = appleInstances('2026-10-06', '2026-10-11');
    w.instances.downloads.push(...next.downloads);
    w.instances.sessions.push(...next.sessions);
    w.rateLimit = { limit: 3600, remaining: 2000 };
    clock.advance(60_000);
    // the summary row update fails (only the error state may be written)
    database.$client.exec(
      `CREATE TRIGGER fail_summary BEFORE UPDATE ON app_stats WHEN NEW.status <> 'error' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
    );
    const failed = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(failed).toMatchObject({ status: 'error', reason: 'store_error', error: { message: 'disk I/O error' } });
    expect(daily(app.id)).toHaveLength(rowsBefore);
    expect(healthOf()).toEqual(before);
    expect(Object.keys(failed?.cursor.apple?.seen?.downloads ?? {})).not.toContain('dl-2026-10-06');

    // the next run fetches the same instances again and ingests them
    database.$client.exec('DROP TRIGGER fail_summary');
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.delivered[2]).toContain('dl-2026-10-06');
    expect(row?.status).toBe('ok');
    expect(daily(app.id).length).toBeGreaterThan(rowsBefore);
    expect(healthOf()?.rateLimit).toEqual({ limit: 3600, remaining: 2000, at: clock.now() });
  });

  it('a caller joining the run in flight gets its deferral and its account stop', async () => {
    const account = addAccount('apple');
    const app = addApp(account, '1500000001');
    const w = appleFake({ fetchError: new StoreError({ kind: 'rate_limited', store: 'apple', op: 'fetchStats', httpStatus: 429 }) });
    inject(account, appleStore(w));
    const [manual, job] = await Promise.all([
      refreshStatsOutcome(app.id, 'manual', { now: clock.now }),
      refreshStatsOutcome(app.id, 'schedule', { now: clock.now }),
    ]);
    expect(w.calls.filter((c) => c === 'fetch')).toHaveLength(1);
    expect(manual.deferred).toBe(true);
    expect(job.deferred).toBe(true);

    const other = addAccount('apple');
    const app2 = addApp(other, '1500000002');
    const w2 = appleFake({ findError: new StoreError({ kind: 'auth', store: 'apple', op: 'findStatsRequest', httpStatus: 401 }) });
    inject(other, appleStore(w2));
    const [, joined] = await Promise.all([
      refreshStatsOutcome(app2.id, 'manual', { now: clock.now }),
      refreshStatsOutcome(app2.id, 'schedule', { now: clock.now }),
    ]);
    expect(w2.calls).toHaveLength(1);
    expect(joined).toMatchObject({ stopAccount: true, deferred: false, error: { kind: 'auth' } });
  });
});

// ── Google ─────────────────────────────────────────────────────────────────────────────────────────────────

function playRows(month: string, days: number, gen: string, withActive = true): StatsDailyRow[] {
  const rows: StatsDailyRow[] = [];
  for (let d = 1; d <= days; d += 1) {
    const date = `${month.slice(0, 4)}-${month.slice(4)}-${String(d).padStart(2, '0')}`;
    rows.push({ metric: 'play_user_installs', date, value: 3, processingDate: gen, source: withActive ? 'play_overview' : 'play_country' });
    if (withActive) rows.push({ metric: 'play_active_devices', date, value: 500 + d, processingDate: gen, source: 'play_overview' });
  }
  return rows;
}

describe('refreshStats: Google', () => {
  it('no bucket → needs_setup / bucket_missing without a store call', async () => {
    const account = addAccount('google');
    const app = addApp(account, 'com.acme.tickets');
    const w: GoogleFake = { months: {}, error: null, calls: [] };
    inject(account, googleStore(w));
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(row).toMatchObject({ status: 'needs_setup', reason: 'bucket_missing', downloadsReason: 'bucket_missing', activeReason: 'bucket_missing' });
    expect(w.calls).toEqual([]);
  });

  it('overview: installs summed, active devices from the newest date; unchanged months are not re-read', async () => {
    const account = addAccount('google', { gcsBucketId: 'pubsite_prod_rev_123' });
    const app = addApp(account, 'com.acme.tickets');
    const w: GoogleFake = {
      months: {
        '202609': { file: 'overview', generation: 'g9', rows: playRows('202609', 30, 'g9') },
        '202610': { file: 'overview', generation: 'g10', rows: playRows('202610', 8, 'g10') },
      },
      error: null,
      calls: [],
    };
    inject(account, googleStore(w));
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.calls[0]).toMatchObject({ pkg: 'com.acme.tickets', bucket: 'pubsite_prod_rev_123', months: ['202610', '202609'], known: {} });
    expect(row).toMatchObject({
      status: 'ok',
      source: 'play_overview',
      downloads30d: 90,
      downloadsDays: 30,
      downloadsAsOf: '2026-10-08',
      activeDevices: 508,
      activeAsOf: '2026-10-08',
      downloadsReason: null,
      activeReason: null,
    });
    expect(row?.cursor.google?.months).toEqual({
      '202609': { object: 'stats/installs/installs_com.acme.tickets_202609_overview.csv', generation: 'g9' },
      '202610': { object: 'stats/installs/installs_com.acme.tickets_202610_overview.csv', generation: 'g10' },
    });

    // Play revises the current month: the changed file replaces all of that month's rows
    w.months['202610'] = { file: 'overview', generation: 'g10b', rows: playRows('202610', 5, 'g10b') };
    const next = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.calls[1]?.known).toMatchObject({ '202609': { generation: 'g9' }, '202610': { generation: 'g10' } });
    expect(daily(app.id).filter((r) => r.date.startsWith('2026-10'))).toHaveLength(10);
    expect(next).toMatchObject({ downloadsAsOf: '2026-10-05', activeDevices: 505 });
  });

  it('a newest date weeks ago still sums its 30 full dates (rows older than the last 45 days)', async () => {
    const account = addAccount('google', { gcsBucketId: 'pubsite_prod_rev_123' });
    const app = addApp(account, 'com.acme.tickets');
    const w: GoogleFake = {
      months: {
        '202608': { file: 'overview', generation: 'g8', rows: playRows('202608', 31, 'g8') },
        '202609': { file: 'overview', generation: 'g9', rows: playRows('202609', 10, 'g9') },
      },
      error: null,
      calls: [],
    };
    inject(account, googleStore(w));
    clock.set('2026-09-11T12:00:00Z');
    await refreshStats(app.id, 'schedule', { now: clock.now });
    // a month later the app no longer reports: the newest date stays 09-10
    clock.set('2026-10-12T12:00:00Z');
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(row).toMatchObject({ downloadsAsOf: '2026-09-10', downloads30d: 90, downloadsDays: 30, activeDevices: 510 });
  });

  it('changed months and the cursor are one transaction: a failed summary write keeps the old rows and generations', async () => {
    const account = addAccount('google', { gcsBucketId: 'pubsite_prod_rev_123' });
    const app = addApp(account, 'com.acme.tickets');
    const w: GoogleFake = {
      months: { '202610': { file: 'overview', generation: 'g1', rows: playRows('202610', 8, 'g1') } },
      error: null,
      calls: [],
    };
    inject(account, googleStore(w));
    await refreshStats(app.id, 'schedule', { now: clock.now });
    w.months['202610'] = { file: 'overview', generation: 'g2', rows: playRows('202610', 10, 'g2') };
    database.$client.exec(
      `CREATE TRIGGER fail_summary BEFORE UPDATE ON app_stats WHEN NEW.status <> 'error' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`,
    );
    const failed = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(failed).toMatchObject({ status: 'error', reason: 'store_error', downloadsAsOf: '2026-10-08' });
    expect(daily(app.id).filter((r) => r.metric === 'play_user_installs')).toHaveLength(8);
    expect(failed?.cursor.google?.months?.['202610']?.generation).toBe('g1');
    database.$client.exec('DROP TRIGGER fail_summary');
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(w.calls[2]?.known?.['202610']?.generation).toBe('g1');
    expect(row).toMatchObject({ status: 'ok', downloadsAsOf: '2026-10-10' });
  });

  it('country-only newest month → active n/a country_only, status ok', async () => {
    const account = addAccount('google', { gcsBucketId: 'pubsite_prod_rev_123' });
    const app = addApp(account, 'com.acme.scanner', 'Scanner');
    const w: GoogleFake = {
      months: { '202610': { file: 'country', generation: 'g', rows: playRows('202610', 8, 'g', false) } },
      error: null,
      calls: [],
    };
    inject(account, googleStore(w));
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(row).toMatchObject({ status: 'ok', reason: null, source: 'play_country', downloads30d: 24, activeDevices: null, activeReason: 'country_only' });
  });

  it('no files and no rows → pending / no_files', async () => {
    const account = addAccount('google', { gcsBucketId: 'pubsite_prod_rev_123' });
    const app = addApp(account, 'com.acme.wallet', 'Wallet');
    inject(account, googleStore({ months: {}, error: null, calls: [] }));
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(row).toMatchObject({ status: 'pending', reason: 'no_files', source: null, downloads30d: null });
  });

  it('bucket 403 → bucket_forbidden, 404 → bucket_not_found (values kept)', async () => {
    const account = addAccount('google', { gcsBucketId: 'pubsite_prod_rev_403' });
    const app = addApp(account, 'com.acme.kiosk', 'Kiosk');
    const w: GoogleFake = {
      months: { '202610': { file: 'overview', generation: 'g', rows: playRows('202610', 8, 'g') } },
      error: null,
      calls: [],
    };
    inject(account, googleStore(w));
    await refreshStats(app.id, 'schedule', { now: clock.now });
    w.error = new StoreError({ kind: 'permission', store: 'google', op: 'stats.list', httpStatus: 403 });
    expect(await refreshStats(app.id, 'schedule', { now: clock.now })).toMatchObject({
      status: 'needs_setup',
      reason: 'bucket_forbidden',
      downloads30d: 24,
    });
    w.error = new StoreError({ kind: 'not_found', store: 'google', op: 'stats.list', httpStatus: 404 });
    expect(await refreshStats(app.id, 'schedule', { now: clock.now })).toMatchObject({ status: 'needs_setup', reason: 'bucket_not_found' });
  });

  it('an object 404 after the listing (GCS_OBJECT_NOT_FOUND) → error / store_error with the code, never bucket_not_found', async () => {
    const account = addAccount('google', { gcsBucketId: 'pubsite_prod_rev_123' });
    const app = addApp(account, 'com.acme.kiosk', 'Kiosk');
    const w: GoogleFake = {
      months: { '202610': { file: 'overview', generation: 'g', rows: playRows('202610', 8, 'g') } },
      error: null,
      calls: [],
    };
    inject(account, googleStore(w));
    await refreshStats(app.id, 'schedule', { now: clock.now });
    w.error = new StoreError({ kind: 'not_found', store: 'google', op: 'stats.list', httpStatus: 404, code: STATS_OBJECT_NOT_FOUND });
    expect(await refreshStats(app.id, 'schedule', { now: clock.now })).toMatchObject({
      status: 'error',
      reason: 'store_error',
      downloads30d: 24,
      error: { kind: 'not_found', code: STATS_OBJECT_NOT_FOUND },
    });
  });

  it('an unexpected (non-store) error is recorded as error / store_error, never thrown', async () => {
    const account = addAccount('google', { gcsBucketId: 'pubsite_prod_rev_123' });
    const app = addApp(account, 'com.acme.kiosk');
    const store = { verifyPackage: async () => undefined, fetchStats: async () => Promise.reject(new Error('boom')) };
    inject(account, store as unknown as GoogleStore);
    const row = await refreshStats(app.id, 'schedule', { now: clock.now });
    expect(row).toMatchObject({ status: 'error', reason: 'store_error', error: { kind: 'unknown', message: 'boom' } });
    expect(database.select().from(appStats).all()).toHaveLength(1);
  });
});
