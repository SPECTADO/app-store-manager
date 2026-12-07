import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildDashboard } from '@/lib/domain/dashboard';
import type { ChannelRow, SnapshotEntry, StoreSnapshot } from '@/lib/domain/types';
import { DashboardCards } from './dashboard-cards';
import { channelHref, entryHref } from './entry-link';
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
  it('sends Apple version, submission and phased refs to the production view and builds to the page of their group', () => {
    expect(entryHref('p1', 'apple', entry({ refs: { versionId: 'v' } }))).toBe('/products/p1/production/apple');
    expect(entryHref('p1', 'apple', entry({ refs: { submissionId: 's' } }))).toBe('/products/p1/production/apple');
    expect(entryHref('p1', 'apple', entry({ refs: { phasedId: 'x' } }))).toBe('/products/p1/production/apple');
    expect(entryHref('p1', 'apple', entry({ refs: { buildId: 'b 1', groupId: 'g 1' } }))).toBe('/products/p1/channels/apple/g%201');
    // no group known (older snapshot): the channel list, without a fragment no page renders
    expect(entryHref('p1', 'apple', entry({ refs: { buildId: 'b 1' } }))).toBe('/products/p1/channels/apple');
    expect(entryHref('p1', 'apple', entry({ refs: {} }))).toBe('/products/p1');
  });

  it('sends Play production to the production view and testing tracks to their channel page', () => {
    expect(entryHref('p1', 'google', entry({ refs: { track: 'production', versionCodes: ['1'] } }))).toBe('/products/p1/production/google');
    expect(entryHref('p1', 'google', entry({ refs: { track: 'beta' } }))).toBe('/products/p1/channels/google/beta');
    expect(entryHref('p1', 'google', entry({ refs: {} }))).toBe('/products/p1');
  });
});

describe('channelHref', () => {
  it('links production, TestFlight groups and Play tracks', () => {
    expect(channelHref('p1', { store: 'apple', kind: 'production' })).toBe('/products/p1/production/apple');
    expect(channelHref('p1', { store: 'google', kind: 'production', track: 'production' })).toBe('/products/p1/production/google');
    expect(channelHref('p1', { store: 'apple', kind: 'testflight_external', groupId: 'g 1' })).toBe('/products/p1/channels/apple/g%201');
    expect(channelHref('p1', { store: 'google', kind: 'play_closed', track: 'alpha' })).toBe('/products/p1/channels/google/alpha');
    expect(channelHref('p1', { store: 'apple', kind: 'testflight_internal' })).toBe('/products/p1/channels/apple');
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

describe('DashboardCards', () => {
  it('renders a live version, an attention chip linking to its screen and the sync-age chip', () => {
    const now = Date.parse('2026-10-12T12:00:00Z');
    const channels: ChannelRow[] = [
      {
        key: 'apple:production',
        store: 'apple',
        kind: 'production',
        name: 'Production',
        state: 'rolling_out',
        current: { version: '3.1.0', build: '390', state: 'available', rawState: 'READY_FOR_DISTRIBUTION', refs: {} },
        next: {
          version: '3.2.0',
          build: '400',
          state: 'rolling_out',
          rawState: 'READY_FOR_DISTRIBUTION',
          rollout: { kind: 'phased', state: 'ACTIVE', day: 3, pauseDays: 0 },
          refs: {},
        },
      },
      {
        key: 'apple:group:g1',
        store: 'apple',
        kind: 'testflight_internal',
        name: 'Team',
        state: 'available',
        groupId: 'g1',
        current: { version: '3.3.0', build: '415', state: 'available', rawState: 'VALID', refs: {} },
        next: { version: '3.3.0', build: '416', state: 'in_review', rawState: 'WAITING_FOR_REVIEW', refs: {} },
      },
      {
        key: 'apple:group:g2',
        store: 'apple',
        kind: 'testflight_external',
        name: 'Beta',
        state: 'available',
        groupId: 'g2',
        current: { version: '3.3.0', build: '414', state: 'available', quiet: true, rawState: 'PREPARE_FOR_SUBMISSION', refs: {} },
        next: null,
      },
      { key: 'apple:group:g3', store: 'apple', kind: 'testflight_external', name: 'Empty group', state: 'empty', groupId: 'g3', current: null, next: null },
    ];
    const data = {
      schema: 2,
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
      channels,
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
    const html = renderToStaticMarkup(createElement(DashboardCards, { rows, now }));
    expect(html).toContain('href="/products/p1/production/apple"');
    expect(html).toContain('href="/products/p1/channels/apple/g1"');
    expect(html).toContain('3.1.0 (390)');
    // The rollout belongs to the next version, not to the one most users still have (design §3.1).
    expect(html).toContain('next 3.2.0 (400)');
    expect(html).toContain('Rolling out');
    expect(html).toContain('phased day 3 of 7');
    expect(html).toMatch(/3\.1\.0 \(390\)<\/span><span[^>]*>Available/);
    expect(html).toContain('next 3.3.0 (416)');
    expect(html).toContain('In review');
    expect(html).toContain('Draft');
    expect(html).toContain('Empty');
    expect(html).toContain('Rejected');
    expect(html).toContain('1 need attention');
    expect(html).toContain('synced 1 min ago');
    expect(html).toContain('Not linked');
  });
});

describe('DashboardCards on a schema-1 error row', () => {
  it('shows a placeholder instead of channel rows when the snapshot has no channels', () => {
    const now = Date.parse('2026-10-12T12:00:00Z');
    const data = { schema: 1, store: 'apple', storeAppId: 'a1', appRef: '1', fetchedAt: new Date(now).toISOString(), durationMs: 1, entries: [], stage: {} } as unknown as StoreSnapshot;
    const rows = buildDashboard(
      [{ id: 'p1', name: 'Tickets', apps: [{ storeAppId: 'a1', store: 'apple', name: 'Tickets', snapshot: { status: 'error', data, dataFetchedAt: new Date(now), attemptedAt: new Date(now), error: { message: 'boom', details: [] } as never } }] }],
      now,
    );
    expect(rows[0]?.apple?.channels).toEqual([]);
    expect(renderToStaticMarkup(createElement(DashboardCards, { rows, now }))).toContain('No channel data yet');
  });
});
