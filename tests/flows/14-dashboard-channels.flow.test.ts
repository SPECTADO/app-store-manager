import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { DashboardCell } from '@/lib/domain/dashboard';
import { CHANNEL_STATE_META } from '@/lib/domain/channels';
import { channelHref } from '@/components/dashboard/entry-link';
import { getDashboard } from '@/lib/services/queries';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { runAll } from '@/lib/sync/run-all';
import { insertAdmin } from '@/test/actors';
import { type Flow, connectAccounts, linkProduct, startFlow } from './support';

// Flow 14 (design v2-rework §7.3): after runAll the dashboard carries one row per channel of the seeded stores.
let flow: Flow;

beforeEach(async () => {
  flow = startFlow();
  const admin = insertAdmin(flow.database);
  const accounts = await connectAccounts(admin);
  const ids = FIXTURE_IDS;
  await linkProduct(admin, accounts, 'Tickets', { apple: ids.apple.tickets, google: ids.google.tickets });
  await linkProduct(admin, accounts, 'Scanner', { apple: ids.apple.scanner, google: ids.google.scanner });
  await linkProduct(admin, accounts, 'Wallet', { apple: ids.apple.wallet, google: ids.google.wallet });
  await linkProduct(admin, accounts, 'Promo', { apple: ids.apple.promo });
  await linkProduct(admin, accounts, 'Kiosk', { apple: ids.apple.kiosk, google: ids.google.kiosk });
  await runAll({ jitterMs: 0 });
});

const cell = (name: string, store: 'apple' | 'google'): DashboardCell => {
  const c = getDashboard(flow.clock.now()).find((r) => r.name === name)?.[store];
  if (!c) throw new Error(`no ${store} cell for ${name}`);
  return c;
};
const keys = (c: DashboardCell) => c.channels.map((r) => r.key);

/** The page file a `/products/<id>/...` link resolves to, or null (the dynamic segments are the product id, group id, track). */
function routeFile(href: string): string | null {
  const [, products, , ...rest] = href.split('#')[0]?.split('/') ?? [];
  if (products !== 'products') return null;
  const root = path.join(__dirname, '../../src/app/(app)/products/[productId]');
  const dynamic = rest.length === 3 ? [rest[0], rest[1], rest[1] === 'apple' ? '[groupId]' : '[track]'] : rest;
  const file = path.join(root, ...(dynamic as string[]), 'page.tsx');
  return existsSync(file) ? file : null;
}

describe('flow 14: dashboard channel rows', () => {
  it('Tickets: production, every group, internal, each closed track, and the open track only because it is used', () => {
    expect(keys(cell('Tickets', 'apple'))).toEqual([
      'apple:production',
      'apple:group:bg-t-team',
      'apple:group:bg-t-qa',
      'apple:group:bg-t-public',
    ]);
    expect(keys(cell('Tickets', 'google'))).toEqual([
      'google:track:production',
      'google:track:internal',
      'google:track:alpha',
      'google:track:partners',
      'google:track:beta',
    ]);
    expect(cell('Tickets', 'google').channels.map((c) => c.kind)).toEqual(['production', 'play_internal', 'play_closed', 'play_closed', 'play_open']);
    expect(cell('Tickets', 'apple').channels.map((c) => c.kind)).toEqual(['production', 'testflight_internal', 'testflight_internal', 'testflight_external']);
  });

  it('Scanner, Wallet, Promo and Kiosk: an unused open track has no row; an empty internal track keeps its row', () => {
    for (const name of ['Scanner', 'Wallet', 'Kiosk'] as const) {
      const c = cell(name, 'google');
      expect(c.channels.filter((r) => r.kind === 'play_open').map((r) => r.key)).toEqual(name === 'Wallet' ? ['google:track:beta'] : []);
      expect(c.channels[0]?.kind).toBe('production');
      expect(c.channels.some((r) => r.kind === 'play_internal')).toBe(true);
    }
    expect(keys(cell('Promo', 'apple'))).toEqual(['apple:production', 'apple:group:bg-p-ext']);
    expect(cell('Wallet', 'google').channels.find((r) => r.kind === 'play_internal')).toMatchObject({ state: 'empty', current: null });
  });

  it('every state is from the vocabulary and every row has a link that resolves to an existing route', () => {
    const rows = getDashboard(flow.clock.now());
    const vocabulary = Object.keys(CHANNEL_STATE_META);
    let checked = 0;
    for (const row of rows) {
      for (const c of [row.apple, row.google]) {
        if (!c) continue;
        for (const ch of c.channels) {
          checked += 1;
          expect(vocabulary, `${ch.key} state ${ch.state}`).toContain(ch.state);
          if (ch.state === 'empty') expect(ch.current).toBeNull();
          else expect(ch.current ?? ch.next, ch.key).not.toBeNull();
          const link = channelHref(row.productId, ch);
          expect(routeFile(decodeURIComponent(link)), `${ch.key} -> ${link}`).not.toBeNull();
          if (ch.store === 'apple' && ch.kind !== 'production') expect(ch.groupId, ch.key).toBeTruthy();
          if (ch.store === 'google' && ch.kind !== 'production') expect(ch.track, ch.key).toBeTruthy();
        }
      }
    }
    expect(checked).toBeGreaterThan(20);
  });
});
