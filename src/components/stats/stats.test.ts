import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AuditRow } from '@/db/schema';
import { REASON_STATUS, REASON_TEXT, STATS_CARD_TITLE, STATS_LABELS, STATS_TOOLTIPS } from '@/lib/domain/stats/labels';
import { statsView } from '@/lib/domain/stats/present';
import type { StatsRowInput } from '@/lib/domain/stats/present';
import type { StatsReason } from '@/lib/domain/stats/types';
import { buildDashboard } from '@/lib/domain/dashboard';
import type { ProductAppView } from '@/lib/services/queries';
import type { SystemHealth } from '@/lib/services/health';

// Client forms import server actions (S3 files); render tests stub them.
vi.mock('@/app/(app)/admin/accounts/actions', () => ({
  setBucketIdAction: vi.fn(),
  createAppleAccountAction: vi.fn(),
  createGoogleAccountAction: vi.fn(),
  mockCredentialsAction: vi.fn(),
  deleteAccountAction: vi.fn(),
  renameAccountAction: vi.fn(),
  replaceSecretAction: vi.fn(),
  testConnectionAction: vi.fn(),
}));
vi.mock('@/app/(app)/products/[productId]/actions', () => ({ refreshAppAction: vi.fn(), refreshStatsAction: vi.fn() }));

const { AccountActions } = await import('@/components/accounts/account-actions');
const { AccountForm } = await import('@/components/accounts/account-form');
const { AuditTable } = await import('@/components/audit/audit-table');
const { DashboardTable } = await import('@/components/dashboard/dashboard-table');
const { SystemCard } = await import('@/components/health/system-card');
const { StorePane } = await import('@/components/product/store-pane');
const { AccountStatsCard } = await import('./account-stats-card');
const { BucketForm } = await import('./bucket-form');
const { StatsCard } = await import('./stats-card');
const { StatsLines } = await import('./stats-lines');
const { RefreshStatsButton } = await import('./refresh-stats-button');

const NOW = Date.parse('2026-10-13T12:00:00Z');
const H = 3_600_000;

function row(over: Partial<StatsRowInput> = {}): StatsRowInput {
  return {
    status: 'ok',
    reason: null,
    downloadsReason: null,
    activeReason: null,
    downloads30d: 12345,
    downloadsDays: 30,
    downloadsAsOf: '2026-10-11',
    redownloads30d: 678,
    activeDevices: 4321,
    activeDays: 30,
    activeAsOf: '2026-10-08',
    source: 'apple_analytics',
    error: null,
    computedAt: new Date(NOW - 3 * H),
    attemptedAt: new Date(NOW - 3 * H),
    ...over,
  };
}

const ALL: StatsReason[] = [
  'not_run', 'collecting', 'no_files', 'admin_required', 'reporting_role_required', 'bucket_missing',
  'bucket_forbidden', 'bucket_not_found', 'report_not_found', 'format', 'store_error', 'no_data_after_72h',
  'stale', 'below_threshold', 'country_only',
];

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

describe('StatsLines (dashboard cell)', () => {
  it('shows the exact Apple labels, formatted values, as-of, and the tooltip as title', () => {
    const out = renderToStaticMarkup(h(StatsLines, { stats: statsView(row(), 'apple', true, NOW) }));
    expect(out).toContain('Downloads (30d)');
    expect(out).toContain('12,345');
    expect(out).toContain('as of Oct 11');
    expect(out).toContain('Avg. daily active devices (30d)');
    expect(out).toContain('4,321');
    expect(out).toContain('as of Oct 8');
    expect(out).toContain(`title="${esc(STATS_TOOLTIPS.apple.downloads)}"`);
    expect(out).toContain(`title="${esc(STATS_TOOLTIPS.apple.active)}"`);
    expect(out).toContain('As of Oct 11, 30 of 30 days.');
  });

  it('shows the exact Google labels and the per-country note', () => {
    const out = renderToStaticMarkup(h(StatsLines, { stats: statsView(row({ source: 'play_country' }), 'google', true, NOW) }));
    expect(out).toContain('Installs (30d)');
    expect(out).toContain('Active devices (30d)');
    expect(out).toContain(esc(`${STATS_TOOLTIPS.google.downloads} Summed from the per-country file.`));
    expect(out).toContain(esc(STATS_TOOLTIPS.google.active));
    expect(STATS_LABELS.google.downloads).toBe('Installs (30d)');
  });

  it('shows (n of 30 days) for a partial window', () => {
    const out = renderToStaticMarkup(h(StatsLines, { stats: statsView(row({ downloadsDays: 9 }), 'apple', true, NOW) }));
    expect(out).toContain('(9 of 30 days)');
  });

  it('no stats row: "n/a" and the pending chip with the not_run hint', () => {
    const out = renderToStaticMarkup(h(StatsLines, { stats: statsView(null, 'apple', true, NOW) }));
    expect(out.match(/n\/a/g)).toHaveLength(2);
    expect(out.match(/>pending</g)).toHaveLength(2);
    expect(out).toContain(`title="${esc(REASON_TEXT.not_run.hint)}"`);
  });

  it.each(ALL)('reason %s: n/a with its chip text and hint as title', (reason) => {
    const v = statsView(row({ downloads30d: null, downloadsReason: reason, downloadsAsOf: null, downloadsDays: null }), 'apple', true, NOW);
    const out = renderToStaticMarkup(h(StatsLines, { stats: v }));
    expect(out).toContain('n/a');
    expect(out).toContain(`>${esc(REASON_TEXT[reason].short)}<`);
    expect(out).toContain(`title="${esc(REASON_TEXT[reason].hint)}"`);
    // the other metric still shows its value
    expect(out).toContain('4,321');
  });

  it('stale keeps the values and chips both metrics', () => {
    const v = statsView(row({ computedAt: new Date(NOW - 8 * 24 * H) }), 'apple', true, NOW);
    const out = renderToStaticMarkup(h(StatsLines, { stats: v }));
    expect(out).toContain('12,345');
    expect(out).toContain('4,321');
    expect(out.match(/>stale</g)).toHaveLength(2);
  });

  it('renders nothing when disabled or absent', () => {
    expect(renderToStaticMarkup(h(StatsLines, { stats: statsView(row(), 'apple', false, NOW) }))).toBe('');
    expect(renderToStaticMarkup(h(StatsLines, { stats: null }))).toBe('');
  });
});

describe('StatsCard (product pane)', () => {
  const render = (v: ReturnType<typeof statsView>, extra: Record<string, unknown> = {}) =>
    renderToStaticMarkup(h(StatsCard, { stats: v, now: NOW, ...extra }));

  it('shows the title, both numbers with info tooltips, redownloads and "computed 3 h ago"', () => {
    const out = render(statsView(row(), 'apple', true, NOW));
    expect(out).toContain(STATS_CARD_TITLE);
    expect(out).toContain('Usage (last 30 days)');
    expect(out).toContain('Downloads (30d)');
    expect(out).toContain('12,345');
    expect(out).toContain(`aria-label="${esc(STATS_TOOLTIPS.apple.downloads)}"`);
    expect(out).toContain(`title="${esc(STATS_TOOLTIPS.apple.active)}"`);
    expect(out).toContain('Redownloads (30d): 678');
    expect(out).toContain('computed <time');
    expect(out).toContain('3 h ago');
    expect(out).not.toContain('role="alert"');
  });

  it('Google has no redownloads line', () => {
    const out = render(statsView(row({ redownloads30d: null }), 'google', true, NOW));
    expect(out).not.toContain('Redownloads');
    expect(out).toContain('Installs (30d)');
  });

  it('refresh slot is rendered when given', () => {
    const out = render(statsView(row(), 'apple', true, NOW), { refresh: h('button', null, 'Refresh stats') });
    expect(out).toContain('Refresh stats');
  });

  it.each(ALL.filter((r) => REASON_TEXT[r] && ['pending'].includes(statusOf(r))))('pending reason %s: info line with the hint', (reason) => {
    const out = render(statsView(row({ downloads30d: null, downloadsReason: reason }), 'apple', true, NOW));
    expect(out).toContain(esc(REASON_TEXT[reason].hint));
    expect(out).not.toContain('role="alert"');
  });

  it.each(ALL.filter((r) => statusOf(r) === 'needs_setup'))('needs_setup reason %s: warning with the hint and, for admins, the account link', (reason) => {
    const v = statsView(row({ downloads30d: null, downloadsReason: reason }), 'apple', true, NOW);
    const admin = render(v, { accountHref: '/admin/accounts/acc1' });
    expect(admin).toContain('role="alert"');
    expect(admin).toContain(esc(REASON_TEXT[reason].hint));
    expect(admin).toContain('href="/admin/accounts/acc1"');
    expect(render(v)).not.toContain('/admin/accounts');
  });

  it.each(ALL.filter((r) => statusOf(r) === 'error' && r !== 'stale'))('error reason %s: danger alert with the message and details', (reason) => {
    const error = { at: NOW, kind: 'upstream', code: 'x', message: 'Apple said no', details: [{ detail: 'segment 3 failed' }], retryable: false };
    const v = statsView(row({ downloads30d: null, downloadsReason: reason, error: error as unknown as StatsRowInput['error'] }), 'apple', true, NOW);
    const out = render(v);
    expect(out).toContain('role="alert"');
    expect(out).toContain(esc(REASON_TEXT[reason].hint));
    expect(out).toContain('Apple said no');
    expect(out).toContain('segment 3 failed');
  });

  it('stale: alert says so, the values stay and the old error text is not repeated', () => {
    const v = statsView(row({ computedAt: new Date(NOW - 9 * 24 * H) }), 'apple', true, NOW);
    const out = render(v);
    expect(out).toContain(esc(REASON_TEXT.stale.hint));
    expect(out).toContain('12,345');
    expect(out).toContain('9 d ago');
  });

  it('below_threshold / country_only: chip only, no alert', () => {
    const a = render(statsView(row({ activeDevices: null, activeReason: 'below_threshold' }), 'apple', true, NOW));
    expect(a).toContain('below threshold');
    expect(a).not.toContain('role="alert"');
    const g = render(statsView(row({ activeDevices: null, activeReason: 'country_only', source: 'play_country' }), 'google', true, NOW));
    expect(g).toContain('not in export');
    expect(g).not.toContain('role="alert"');
  });

  it('not computed yet', () => {
    expect(render(statsView(null, 'apple', true, NOW))).toContain('not computed yet');
  });

  it('renders nothing when disabled', () => {
    expect(render(statsView(row(), 'apple', false, NOW))).toBe('');
  });
});

function statusOf(r: StatsReason) {
  return REASON_STATUS[r];
}

describe('DashboardTable with stats', () => {
  it('renders the stats lines of each cell below the review lines; disabled hides them', () => {
    const app = (stats: ReturnType<typeof statsView>) => ({
      storeAppId: 'a1', store: 'apple' as const, name: 'Tickets', snapshot: null, stats,
    });
    const build = (enabled: boolean) =>
      buildDashboard([{ id: 'p1', name: 'Tickets', apps: [app(statsView(row(), 'apple', enabled, NOW))] }], NOW);
    const on = renderToStaticMarkup(h(DashboardTable, { rows: build(true), now: NOW }));
    expect(on.indexOf('Pending review')).toBeLessThan(on.indexOf('Downloads (30d)'));
    expect(on).toContain('12,345');
    const off = renderToStaticMarkup(h(DashboardTable, { rows: build(false), now: NOW }));
    expect(off).not.toContain('Downloads (30d)');
  });
});

const view = (stats: ReturnType<typeof statsView>): ProductAppView =>
  ({
    app: { id: 'sa1', store: 'apple', name: 'Tickets', bundleId: 'cz.t', storeRef: '1', storeAccountId: 'acc1' },
    accountLabel: 'Acme',
    accountHealth: {},
    snapshot: null,
    stats,
  }) as unknown as ProductAppView;

describe('StorePane with stats', () => {
  it('shows the card with the refresh button; admins get the account link on setup needed', () => {
    const v = statsView(row({ downloads30d: null, downloadsReason: 'admin_required' }), 'apple', true, NOW);
    const admin = renderToStaticMarkup(h(StorePane, { productId: 'p1', view: view(v), now: NOW, isAdmin: true }));
    expect(admin).toContain('Usage (last 30 days)');
    expect(admin).toContain('Refresh stats');
    expect(admin).toContain('href="/admin/accounts/acc1"');
    const member = renderToStaticMarkup(h(StorePane, { productId: 'p1', view: view(v), now: NOW }));
    expect(member).not.toContain('/admin/accounts/acc1');
  });

  it('hides everything stats-related when disabled', () => {
    const out = renderToStaticMarkup(h(StorePane, { productId: 'p1', view: view(statsView(row(), 'apple', false, NOW)), now: NOW }));
    expect(out).not.toContain('Usage (last 30 days)');
    expect(out).not.toContain('Refresh stats');
  });
});

describe('RefreshStatsButton', () => {
  it('posts the storeAppId', () => {
    const out = renderToStaticMarkup(h(RefreshStatsButton, { storeAppId: 'sa1' }));
    expect(out).toContain('name="storeAppId" value="sa1"');
    expect(out).toContain('Refresh stats');
  });
});

describe('account pages', () => {
  it('Apple card shows the Admin-role note; Google card shows the bucket field with the help text', () => {
    const apple = renderToStaticMarkup(h(AccountStatsCard, { store: 'apple' }));
    expect(apple).toContain('Usage stats');
    expect(apple).toContain('Creating the analytics report request needs the Admin role once per app; afterwards Sales and Reports is enough');
    const google = renderToStaticMarkup(
      h(AccountStatsCard, { store: 'google', bucketForm: h(BucketForm, { accountId: 'acc2', gcsBucketId: 'pubsite_prod_rev_123' }) }),
    );
    expect(google).toContain('name="gcsBucketId"');
    expect(google).toContain('value="pubsite_prod_rev_123"');
    expect(google).toContain('name="accountId" value="acc2"');
    expect(google).toContain(esc("Play Console › Download reports › Copy Cloud Storage URI. The service account needs 'View app information' set to Global."));
  });

  it('Google create form has the optional bucket field; Apple does not; disabled hides it', () => {
    expect(renderToStaticMarkup(h(AccountForm, { store: 'google', mockMode: false }))).toContain('name="gcsBucketId"');
    expect(renderToStaticMarkup(h(AccountForm, { store: 'google', mockMode: false, statsEnabled: false }))).not.toContain('gcsBucketId');
    expect(renderToStaticMarkup(h(AccountForm, { store: 'apple', mockMode: false }))).not.toContain('gcsBucketId');
  });

  it('Apple replace-secret dialog states the Issuer-ID rule', () => {
    const out = renderToStaticMarkup(
      h(AccountActions, { accountId: 'a', store: 'apple', label: 'Acme', keyIdentity: 'ABCDE12345', linkedAppCount: 0 }),
    );
    expect(out).toContain('Same Issuer ID required; the Key ID may change (e.g. rotate to an Admin key)');
  });
});

describe('health SystemCard stats', () => {
  const system: SystemHealth = {
    appVersion: '0.1.0', storeMode: 'mock', nodeEnv: 'production', dbFileBytes: 1, walBytes: 0, migrationsApplied: 2, migrationsPending: 0,
    keyMismatchAccounts: 0, trustProxyWarning: false, syncIntervalMinutes: 10,
  backup: { scheduled: false, lastRunAt: null, lastStatus: null, nextRun: null },
    scheduler: { enabled: true, running: false, lastStart: null, lastEnd: null, lastDurationMs: null, lastCounts: null, nextRun: null },
  };
  it('shows last/next run, counts and stale apps', () => {
    const out = renderToStaticMarkup(
      h(SystemCard, {
        system, now: NOW,
        stats: {
          enabled: true, running: false, lastStart: NOW - 2 * H, lastEnd: NOW - 2 * H + 1000, nextRun: NOW + 5 * H,
          lastCounts: { ok: 4, pending: 1, needsSetup: 2, error: 0, deferred: 1, skipped: 0 }, staleApps: 3, cron: '30 4 * * *',
        },
      }),
    );
    expect(out).toContain('Usage stats');
    expect(out).toContain('4 ok, 1 pending, 2 setup needed, 0 failed, 1 deferred');
    expect(out).toContain('2 h ago');
    expect(out).toContain('in 5 h');
    expect(out).toContain('3 not refreshed for over 7 days');
    expect(out).toContain('30 4 * * *');
  });
  it('STATS_ENABLED=false hides the card entirely; without stats there is no card', () => {
    const off = renderToStaticMarkup(
      h(SystemCard, { system, now: NOW, stats: { enabled: false, running: false, lastStart: null, lastEnd: null, nextRun: null, lastCounts: null, staleApps: 0 } }),
    );
    expect(off).not.toContain('Usage stats');
    expect(off).not.toContain('STATS_ENABLED');
    expect(off).not.toContain('Stale apps');
    expect(renderToStaticMarkup(h(SystemCard, { system, now: NOW }))).not.toContain('Usage stats');
  });
});

describe('AuditTable System actor', () => {
  it('shows "System" for the scheduler and the email for users', () => {
    const base = {
      id: 1, at: new Date(NOW), finishedAt: new Date(NOW), userId: null, userEmail: 'system (scheduler)', action: 'apple.stats.setup',
      store: 'apple', productId: null, storeAppId: null, storeAccountId: null, target: 'Tickets', params: {}, outcome: 'ok',
      errorKind: null, errorCode: null, errorMessage: null, progress: null, durationMs: 5,
    } as unknown as AuditRow;
    const out = renderToStaticMarkup(h(AuditTable, { rows: [base, { ...base, id: 2, userId: 'u1', userEmail: 'a@acme.example' }], now: NOW }));
    expect(out).toContain('>System<');
    expect(out).not.toContain('system (scheduler)');
    expect(out).toContain('a@acme.example');
  });
});
