import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BuildPicker, buildOptionText } from '@/components/play/build-picker';
import { buildPlayProductionView } from '@/lib/services/google-release';
import { type MockWorld, FIXTURE_IDS, seedFixture } from '@/lib/stores/mock/fixture';
import { createMockGoogleStore } from '@/lib/stores/mock/google';
import { createMockWorld } from '@/lib/stores/mock/world';
import { createFakeClock } from '@/test/fake-clock';

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { PlayWizard } from '@/components/release/play-wizard';
import { PlayLive, liveDetail } from './play-live';

let world: MockWorld;

beforeEach(() => {
  world = createMockWorld(seedFixture(), { clock: createFakeClock().now });
});

async function view(pkg: string) {
  const store = createMockGoogleStore({ credentials: { clientEmail: 'mock@example.com' }, accountId: 'a1', world });
  return buildPlayProductionView(await store.getReleaseContext(pkg), {
    storeAppId: 's1',
    productId: 'p1',
    productName: 'Product',
    appName: 'App',
    packageName: pkg,
    managedPublishing: 'on',
    versionLabels: {},
  });
}

describe('BuildPicker', () => {
  it('stays backward compatible: plain options render as before, with the manual input', () => {
    const out = renderToStaticMarkup(h(BuildPicker, { options: [{ versionCode: '5', label: '1.0 (5)' }] }));
    expect(out).toContain('<option value="5">1.0 (5)</option>');
    expect(out).toContain('Or enter a versionCode');
    expect(out).not.toContain('disabled=""');
  });

  it('shows AAB / APK and disables an ineligible build with its reason', () => {
    const ok = { versionCode: '336', label: '3.5.0 (336)', type: 'bundle' as const, disabledReason: null };
    const old = { versionCode: '300', label: 'versionCode 300', type: 'apk' as const, disabledReason: 'not newer than live' };
    const options = [ok, old];
    const out = renderToStaticMarkup(h(BuildPicker, { options, allowManual: false }));
    expect(out).toContain('AAB · 3.5.0 (336)');
    expect(out).toMatch(/<option value="300" disabled="">APK · versionCode 300 \(cannot be sent: not newer than live\)<\/option>/);
    expect(out).not.toContain('<option value="336" disabled');
    expect(out).not.toContain('Or enter a versionCode');
    expect(buildOptionText(old)).toBe('APK · versionCode 300 (cannot be sent: not newer than live)');
  });
});

describe('PlayLive', () => {
  it('shows both the fully live release and the rolling one', async () => {
    const v = await view(FIXTURE_IDS.google.tickets);
    const out = renderToStaticMarkup(h(PlayLive, { live: v.live }));
    expect(out).toContain('3.3.0');
    expect(out).toContain('Rolling out to 20 % of users');
    expect(out).toContain('3.2.0');
    expect(out).toContain('Live for all users');
    expect(out).toContain('Rolling out');
    expect(out).toContain('Available');
  });

  it('halted and empty', async () => {
    const v = await view(FIXTURE_IDS.google.wallet);
    expect(renderToStaticMarkup(h(PlayLive, { live: v.live }))).toContain('Halted at 20 %');
    expect(renderToStaticMarkup(h(PlayLive, { live: [] }))).toContain('Nothing is live on production yet');
    expect(liveDetail({ state: 'halted', fraction: null })).toBe('Halted');
  });
});

describe('production page body (PlayWizard with a production view)', () => {
  it('rolling out: live list, rollout controls, build picker with types and the supersede dry-run', async () => {
    const out = renderToStaticMarkup(h(PlayWizard, { view: await view(FIXTURE_IDS.google.tickets) }));
    expect(out).toContain('Live production releases');
    expect(out).toContain('Halt rollout');
    expect(out).toContain('AAB · ');
    expect(out).toContain('APK · ');
    expect(out).toContain('(cannot be sent: ');
    expect(out).not.toContain('Or enter a versionCode');
  });

  it('in review: no send form', async () => {
    const out = renderToStaticMarkup(h(PlayWizard, { view: await view(FIXTURE_IDS.google.kiosk) }));
    expect(out).not.toContain('Submit release');
  });
});
