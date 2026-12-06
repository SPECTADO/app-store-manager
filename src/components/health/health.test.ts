import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AccountHealthView, AppHealthView, SystemHealth } from '@/lib/services/health';
import { AccountsTable } from './accounts-table';
import { AppsTable } from './apps-table';
import { formatBytes } from './format';
import { MockUserManagementControls } from './mock-controls';
import { SystemCard } from './system-card';

const NOW = Date.parse('2026-10-12T12:00:00Z');

const system: SystemHealth = {
  appVersion: '0.1.0',
  storeMode: 'mock',
  nodeEnv: 'production',
  dbFileBytes: 2048,
  walBytes: 0,
  migrationsApplied: 1,
  migrationsPending: 0,
  keyMismatchAccounts: 2,
  trustProxyWarning: true,
  syncIntervalMinutes: 10,
  backup: { scheduled: false, lastRunAt: null, lastStatus: null, nextRun: null },
  scheduler: { enabled: true, running: false, lastStart: NOW - 60_000, lastEnd: NOW - 50_000, lastDurationMs: 10_000, lastCounts: { ok: 3, error: 1, deferred: 0 }, nextRun: NOW + 540_000 },
};

describe('SystemCard', () => {
  it('shows the key mismatch, the TRUST_PROXY warning and the scheduler status', () => {
    const out = renderToStaticMarkup(h(SystemCard, { system, now: NOW }));
    expect(out).toContain('2 accounts are encrypted with a');
    expect(out).toContain('TRUST_PROXY is off');
    expect(out).toContain('3 ok, 1 failed, 0 deferred');
    expect(out).toContain('every 10 min');
    expect(out).toContain('2.0 KB');
  });

  it('is quiet when everything is fine and the scheduler is disabled', () => {
    const out = renderToStaticMarkup(
      h(SystemCard, { system: { ...system, keyMismatchAccounts: 0, trustProxyWarning: false, scheduler: { ...system.scheduler, enabled: false } }, now: NOW }),
    );
    expect(out).not.toContain('role="alert"');
    expect(out).toContain('SYNC_ENABLED=false');
  });
});

const account: AccountHealthView = {
  id: 'a1', label: 'Apple A', store: 'apple', keyIdentity: 'KEY1', appCount: 2, lastOkAt: NOW - 120_000,
  lastError: null, rateLimit: { limit: 3500, remaining: 120, at: NOW - 1000 }, deferredUntil: NOW + 600_000,
  projectedHourlyCalls: 36, projectedHourlyPercent: 1, projectionWarning: false, keyMismatch: false,
};

describe('AccountsTable', () => {
  it('shows the rate budget, the deferral and never a secret', () => {
    const out = renderToStaticMarkup(h(AccountsTable, { accounts: [account], now: NOW }));
    expect(out).toContain('120 / 3500');
    expect(out).toContain('deferred until');
    expect(out).toContain('36 calls/h');
    expect(out).not.toMatch(/secret|PRIVATE/i);
  });
});

const app: AppHealthView = {
  id: 'app1', productId: 'p1', productName: 'Tickets', store: 'apple', name: 'Tickets', accountLabel: 'Apple A',
  hasSnapshot: true, status: 'error', dataFetchedAt: NOW - 3_600_000, attemptedAt: NOW - 1000, durationMs: 800,
  errorMessage: 'Apple is down', errorKind: 'transient',
};

describe('AppsTable', () => {
  it('shows the mock controls only when asked', () => {
    const without = renderToStaticMarkup(h(AppsTable, { apps: [app], now: NOW, mockControls: false }));
    expect(without).not.toContain('Advance review now');
    expect(without).toContain('Apple is down');
    const withControls = renderToStaticMarkup(h(AppsTable, { apps: [app], now: NOW, mockControls: true }));
    expect(withControls).toContain('Advance review now');
    expect(withControls).toContain('Reject review');
  });
});

describe('formatBytes', () => {
  it('formats', () => {
    expect(formatBytes(null)).toBe('n/a');
    expect(formatBytes(10)).toBe('10 B');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});

describe('MockUserManagementControls', () => {
  it('offers allow and forbid per store', () => {
    const html = renderToStaticMarkup(h(MockUserManagementControls));
    expect(html).toContain('Mock store-user management');
    expect(html).toContain('name="store" value="apple"');
    expect(html).toContain('name="store" value="google"');
    expect(html.match(/name="enabled"[^>]*value="true"|value="true"[^>]*name="enabled"/g)).toHaveLength(2);
    expect(html.match(/name="enabled"[^>]*value="false"|value="false"[^>]*name="enabled"/g)).toHaveLength(2);
  });
});
