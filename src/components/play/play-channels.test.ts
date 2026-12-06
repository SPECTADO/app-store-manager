import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ChannelRow } from '@/lib/domain/types';
import type { PlayChannelView } from '@/lib/services/play-tracks';

vi.mock('@/app/(app)/products/[productId]/channels/google/actions', () => ({
  promoteToTrackAction: vi.fn(),
  setPlayJoinLinkAction: vi.fn(),
}));

import { ReleasesCard } from '../channels/google/releases-card';
import { PLAY_TESTERS_TEXT, TestersCard } from '../channels/google/testers-card';
import { JoinLinkCard } from '../channels/google/join-link-card';
import { PromoteForm } from './promote-form';
import { TracksTable } from './tracks-table';

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

const row = (track: string, name: string): ChannelRow => ({
  key: `google:track:${track}`,
  store: 'google',
  kind: 'play_closed',
  name,
  state: 'rolling_out',
  current: { version: '3.3.0', build: '330', state: 'available', rawState: 'completed', refs: {} },
  next: { version: '3.3.1', build: '331', state: 'rolling_out', rawState: 'inProgress', refs: {} },
});

describe('TracksTable', () => {
  it('links each channel to its page and marks stored links', () => {
    const out = html(
      h(TracksTable, {
        productId: 'p1',
        view: { channels: [{ ...row('alpha', 'Closed testing · alpha'), track: 'alpha' }], links: { alpha: 'https://play.google.com/x' } },
      }),
    );
    expect(out).toContain('href="/products/p1/channels/google/alpha"');
    expect(out).toContain('Closed testing · alpha');
    expect(out).toContain('Stored');
  });
});

describe('PromoteForm', () => {
  it('targets the page track and lists APK builds', () => {
    const ctx = {
      packageName: 'com.acme',
      languages: ['en-US'],
      targets: ['alpha'],
      candidates: [
        { versionCode: '300', label: 'versionCode 300', name: null, sha256: null, type: 'apk' as const, tracks: [], where: 'not on any track', releaseNotes: [] },
      ],
    };
    const out = html(h(PromoteForm, { productId: 'p1', track: 'alpha', ctx, values: {} }));
    expect(out).toContain('action="/products/p1/channels/google/alpha"');
    expect(out).toContain('[APK]');
    expect(out).toContain('Send a build to alpha');
    expect(out).not.toContain('name="track"');
  });
  it('keeps a manually typed versionCode after Review', () => {
    const ctx = { packageName: 'com.acme', languages: [], targets: ['alpha'], candidates: [] };
    const out = html(h(PromoteForm, { productId: 'p1', track: 'alpha', ctx, values: { manualVersionCode: '345', notes: 'n' } }));
    expect(out).toMatch(/<input[^>]*name="manualVersionCode"[^>]*value="345"/);
  });
});

describe('channel cards', () => {
  it('renders releases with their state and an empty hint', () => {
    const releases: PlayChannelView['releases'] = [
      { slot: { version: '3.3.1', build: '331', state: 'rolling_out', rawState: 'inProgress', refs: {}, rollout: { kind: 'staged', status: 'inProgress', fraction: 0.2 } }, versionCodes: ['331'], status: 'inProgress' },
    ];
    expect(html(h(ReleasesCard, { releases }))).toContain('20 %');
    expect(html(h(ReleasesCard, { releases: [] }))).toContain('No releases on this track');
  });

  it('shows testers read-only with the API-limit text and a console link', () => {
    const out = html(h(TestersCard, { testers: { googleGroups: ['g@googlegroups.com'] }, consoleUrl: 'https://play.google.com/console' }));
    expect(out).toContain('g@googlegroups.com');
    expect(out).toContain(PLAY_TESTERS_TEXT.slice(0, 40));
    expect(out).toContain('href="https://play.google.com/console"');
    expect(html(h(TestersCard, { testers: { error: 'boom' }, consoleUrl: 'x' }))).toContain('boom');
  });

  it('shows the stored link to everyone and the edit form to admins only', () => {
    const base = { storeAppId: 'a1', track: 'alpha', link: 'https://play.google.com/apps/testing/x' };
    const member = html(h(JoinLinkCard, { ...base, isAdmin: false }));
    expect(member).toContain('value="https://play.google.com/apps/testing/x"');
    expect(member).not.toContain('name="url"');
    const admin = html(h(JoinLinkCard, { ...base, isAdmin: true }));
    expect(admin).toContain('name="url"');
    expect(html(h(JoinLinkCard, { ...base, link: null, isAdmin: false }))).toContain('No link stored');
  });
});
