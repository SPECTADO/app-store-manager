import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildDashboard } from '@/lib/domain/dashboard';
import type { SnapshotEntry, StoreSnapshot } from '@/lib/domain/types';
import { DashboardTable } from './dashboard-table';
import { entryHref } from './entry-link';
import { entryTitle, rolloutText } from './entry-text';

const entry = (over: Partial<SnapshotEntry>): SnapshotEntry => ({
  bucket: 'live',
  key: 'k',
  label: '3.2.0 (400)',
  version: '3.2.0',
  build: '400',
  rawState: 'READY_FOR_DISTRIBUTION',
  refs: {},
  ...over,
});

describe('entryHref (attention chips deep-link via refs)', () => {
  it('sends Apple version, submission and phased refs to the release wizard and builds to TestFlight', () => {
    expect(entryHref('p1', 'apple', entry({ refs: { versionId: 'v' } }))).toBe('/products/p1/release/apple');
    expect(entryHref('p1', 'apple', entry({ refs: { submissionId: 's' } }))).toBe('/products/p1/release/apple');
    expect(entryHref('p1', 'apple', entry({ refs: { phasedId: 'x' } }))).toBe('/products/p1/release/apple');
    expect(entryHref('p1', 'apple', entry({ refs: { buildId: 'b 1' } }))).toBe('/products/p1/apple#build-b%201');
  });

  it('sends Play production to the wizard and testing tracks to the tracks screen', () => {
    expect(entryHref('p1', 'google', entry({ refs: { track: 'production', versionCodes: ['1'] } }))).toBe('/products/p1/release/google');
    expect(entryHref('p1', 'google', entry({ refs: { track: 'beta' } }))).toBe('/products/p1/google');
    expect(entryHref('p1', 'google', entry({ refs: {} }))).toBe('/products/p1');
  });
});

describe('rollout text', () => {
  it('describes phased and staged rollouts', () => {
    expect(rolloutText(entry({ rollout: { kind: 'phased', state: 'ACTIVE', day: 3, pauseDays: 0 } }))).toBe('phased day 3 of 7');
    expect(rolloutText(entry({ rollout: { kind: 'phased', state: 'PAUSED', day: 2, pauseDays: 1 } }))).toBe('phased, paused on day 2');
    expect(rolloutText(entry({ rollout: { kind: 'staged', status: 'inProgress', fraction: 0.2 } }))).toBe('staged 20 %');
    expect(entryTitle(entry({ rollout: { kind: 'staged', status: 'halted', fraction: 0.2 } }))).toBe('3.2.0 (400), halted at 20 %');
    expect(rolloutText(entry({}))).toBeNull();
  });
});

describe('DashboardTable', () => {
  it('renders a live version, an attention chip linking to its screen and the sync-age chip', () => {
    const now = Date.parse('2026-10-12T12:00:00Z');
    const data = {
      schema: 1,
      store: 'apple',
      storeAppId: 'a1',
      appRef: '1',
      fetchedAt: new Date(now - 60_000).toISOString(),
      durationMs: 1,
      entries: [
        entry({ key: 'asv:1', refs: { versionId: 'asv-1' } }),
        entry({ bucket: 'rejected', key: 'asv:2', label: '3.3.0 (415)', rawState: 'REJECTED', hint: 'Fix and resubmit', refs: { versionId: 'asv-2' } }),
      ],
      stage: {},
    } satisfies StoreSnapshot;
    const rows = buildDashboard(
      [
        {
          id: 'p1',
          name: 'Tickets',
          apps: [
            {
              storeAppId: 'a1',
              store: 'apple',
              name: 'Tickets',
              snapshot: { status: 'ok', data, dataFetchedAt: new Date(now - 60_000), attemptedAt: new Date(now - 60_000), error: null },
            },
          ],
        },
      ],
      now,
    );
    const html = renderToStaticMarkup(createElement(DashboardTable, { rows, now }));
    expect(html).toContain('3.2.0 (400)');
    expect(html).toContain('href="/products/p1/release/apple"');
    expect(html).toContain('Rejected');
    expect(html).toContain('1 need attention');
    expect(html).toContain('synced 1 min ago');
    expect(html).toContain('Not linked');
  });
});
