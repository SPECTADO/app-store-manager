import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { testflightBuildSlot } from '@/lib/domain/channels';
import type { ChannelRow } from '@/lib/domain/types';
import { aBuild, aGroup } from '@/test/builders';

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { AddTestersForm, TesterResults } from './add-testers-form';
import { ChannelList } from './channel-list';
import { GroupBuilds } from './group-builds';
import { PublicLinkCard } from './public-link';
import { SendBuild, type SendOption } from './send-build';
import { TestersPanel } from './testers-panel';

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const NOW = Date.parse('2026-10-12T12:00:00Z');

describe('ChannelList', () => {
  const row = (over: Partial<ChannelRow>): ChannelRow => ({
    key: 'apple:group:g1',
    store: 'apple',
    kind: 'testflight_external',
    name: 'Public Beta',
    state: 'available',
    current: { version: '3.3.0', build: '415', state: 'available', rawState: 'IN_BETA_TESTING', refs: {} },
    next: null,
    groupId: 'g1',
    ...over,
  });
  it('links groups to their detail page and production to the production page, with state and link', () => {
    const out = html(
      h(ChannelList, {
        productId: 'p1',
        rows: [
          row({ key: 'apple:production', kind: 'production', name: 'Production', groupId: undefined }),
          row({ publicLink: 'https://testflight.apple.com/join/ABC' }),
          row({ key: 'apple:group:g 2', groupId: 'g 2', name: 'Team', kind: 'testflight_internal', allBuilds: true, state: 'empty', current: null }),
        ],
      }),
    );
    expect(out).toContain('href="/products/p1/production/apple"');
    expect(out).toContain('href="/products/p1/channels/apple/g1"');
    expect(out).toContain('href="/products/p1/channels/apple/g%202"');
    expect(out).toContain('Available');
    expect(out).toContain('Empty');
    expect(out).toContain('3.3.0 (415)');
    expect(out).toContain('https://testflight.apple.com/join/ABC');
    expect(out).toContain('all builds');
  });
});

describe('GroupBuilds', () => {
  const group = aGroup({ id: 'g1', name: 'Public Beta' });
  const entry = (b = aBuild({ id: 'b1', number: '420', marketingVersion: '3.3.1', groupIds: ['g1'] })) => ({
    build: b,
    slot: testflightBuildSlot(b, group),
  });
  it('shows the state in the group, Remove and the review step', () => {
    const out = html(h(GroupBuilds, { storeAppId: 's1', group, builds: [entry()], now: NOW }));
    expect(out).toContain('420');
    expect(out).toContain('Ready to submit for beta review');
    expect(out).toContain('Needs action');
    expect(out).toContain('>Remove<');
    expect(out).toContain('Submit for beta review');
  });
  it('offers the export compliance declarations for a build missing them', () => {
    const b = aBuild({ id: 'b2', groupIds: ['g1'], externalState: 'MISSING_EXPORT_COMPLIANCE', usesNonExemptEncryption: null });
    const out = html(h(GroupBuilds, { storeAppId: 's1', group, builds: [entry(b)], now: NOW }));
    expect(out).toContain('Declare: uses encryption');
    expect(out).not.toContain('Submit for beta review');
  });
  it('shows an expired build as Expired (not as an unknown state) and still offers Remove', () => {
    const b = aBuild({ id: 'b3', groupIds: ['g1'], expired: true, internalState: 'EXPIRED', externalState: 'EXPIRED' });
    const out = html(h(GroupBuilds, { storeAppId: 's1', group, builds: [{ ...entry(b), expired: true }], now: NOW }));
    expect(out).toContain('>Expired<');
    expect(out).not.toContain('Unknown state');
    expect(out).not.toContain('Needs action');
    expect(out).toContain('>Remove<');
    expect(testflightBuildSlot(b, group).hint).toBe('Expired');
  });
  it('posts the group with the review and export compliance forms (builds older than the newest 200 are found by it)', () => {
    const b = aBuild({ id: 'b2', groupIds: ['g1'], externalState: 'MISSING_EXPORT_COMPLIANCE', usesNonExemptEncryption: null });
    const out = html(h(GroupBuilds, { storeAppId: 's1', group, builds: [entry(), entry(b)], now: NOW }));
    expect(out.match(/name="groupId" value="g1"/g)?.length).toBe(5); // 2 x Remove, Submit, 2 x Declare
  });
  it('has no Remove for an all-builds group and an empty state without builds', () => {
    const all = aGroup({ id: 'g1', hasAccessToAllBuilds: true });
    const b = aBuild({ groupIds: [], externalState: 'IN_BETA_TESTING' });
    const out = html(h(GroupBuilds, { storeAppId: 's1', group: all, builds: [{ build: b, slot: testflightBuildSlot(b, all) }], now: NOW }));
    expect(out).not.toContain('>Remove<');
    expect(html(h(GroupBuilds, { storeAppId: 's1', group, builds: [], now: NOW }))).toContain('No builds in this group yet');
  });
});

describe('SendBuild', () => {
  const options: SendOption[] = [
    { buildId: 'b1', label: '3.3.1 (420)', refusal: null, needsReview: true, blockers: [], warnings: [], inGroup: false },
    { buildId: 'b2', label: '3.3.0 (415)', refusal: 'Already in this group', needsReview: false, blockers: [], warnings: [], inGroup: true },
  ];
  it('lists the builds, disables the refused one with its reason and keeps Send disabled until one is chosen', () => {
    const out = html(h(SendBuild, { storeAppId: 's1', groupId: 'g1', groupName: 'Public Beta', isInternal: false, options }));
    expect(out).toContain('3.3.1 (420)');
    expect(out).toMatch(/<option[^>]*disabled[^>]*>3\.3\.0 \(415\) - Already in this group/);
    expect(out).toMatch(/<button[^>]*disabled[^>]*>Send</);
  });
});

describe('PublicLinkCard', () => {
  it('shows the copy field, Disable and the limit form for an enabled link', () => {
    const g = aGroup({ id: 'g1', publicLinkEnabled: true, publicLink: 'https://testflight.apple.com/join/ABC', publicLinkLimitEnabled: true, publicLinkLimit: 500 });
    const out = html(h(PublicLinkCard, { storeAppId: 's1', group: g }));
    expect(out).toContain('value="https://testflight.apple.com/join/ABC"');
    expect(out).toContain('Disable link');
    expect(out).toContain('Enabled');
    expect(out).toContain('name="limit"');
    expect(out).toContain('min="1"');
    expect(out).toContain('max="10000"');
    expect(out).toContain('value="500"');
    expect(out).toContain('No limit');
  });
  it('offers only Enable for a disabled link', () => {
    const out = html(h(PublicLinkCard, { storeAppId: 's1', group: aGroup({ id: 'g1' }) }));
    expect(out).toContain('Enable link');
    expect(out).not.toContain('Disable link');
    expect(out).not.toContain('name="limit"');
  });
});

describe('TestersPanel', () => {
  const group = aGroup({ id: 'g1', name: 'Public Beta' });
  it('lists testers, shows public-link joiners without an email, and the multi-email add form', () => {
    const out = html(
      h(TestersPanel, {
        storeAppId: 's1',
        group,
        error: null,
        testers: [
          { id: 't1', email: 'a@example.com', firstName: 'A', lastName: 'B', inviteType: 'EMAIL', state: 'INVITED' },
          { id: 't2', email: null, firstName: null, lastName: null, inviteType: 'PUBLIC_LINK', state: 'INSTALLED' },
        ],
      }),
    );
    expect(out).toContain('a@example.com');
    expect(out).toContain('Joined by public link');
    expect(out).toContain('<textarea');
    expect(out).toContain('name="testers"');
    expect(out).toContain('Add testers');
  });
  it('shows the read error and still the add form; internal groups get the ASC-user note', () => {
    const out = html(h(TestersPanel, { storeAppId: 's1', group: aGroup({ isInternal: true }), testers: null, error: 'Not found in store' }));
    expect(out).toContain('Not found in store');
    expect(out).toContain('Internal groups accept only App Store Connect users.');
  });
});

describe('add form results', () => {
  it('renders one row per email with its status', () => {
    const out = html(
      h(TesterResults, {
        items: [
          { label: 'a@example.com', status: 'ok' },
          { label: 'b@example.com', status: 'refused', message: 'Not an App Store Connect user' },
        ],
      }),
    );
    expect(out).toContain('a@example.com');
    expect(out).toContain('refused');
    expect(out).toContain('Not an App Store Connect user');
  });
  it('renders idle without a message', () => {
    const out = html(h(AddTestersForm, { storeAppId: 's1', groupId: 'g1', isInternal: false }));
    expect(out).not.toContain('role="alert"');
  });
});
