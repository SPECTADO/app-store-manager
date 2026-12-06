import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAppleProductionView } from '@/lib/services/apple-release';
import { createMockAppleStore } from '@/lib/stores/mock/apple';
import { FIXTURE_IDS, type MockWorld, seedFixture } from '@/lib/stores/mock/fixture';
import { createMockWorld } from '@/lib/stores/mock/world';
import { createFakeClock } from '@/test/fake-clock';

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { AppleWizard } from './apple-wizard';

let world: MockWorld;

beforeEach(() => {
  world = createMockWorld(seedFixture(), { clock: createFakeClock().now });
});

async function appleHtml(appId: string): Promise<string> {
  const store = createMockAppleStore({ credentials: { keyId: 'MOCK000001' }, world });
  const view = buildAppleProductionView(await store.getReleaseContext(appId), {
    storeAppId: 's1',
    productId: 'p1',
    productName: 'Product',
    appName: 'App',
    appId,
  });
  return renderToStaticMarkup(h(AppleWizard, { view }));
}

describe('Apple wizard renders only the allowed actions', () => {
  it('draft with a live phased rollout: draft form, submit, and the rollout panel', async () => {
    const out = await appleHtml(FIXTURE_IDS.apple.tickets);
    expect(out).toContain('Send to review');
    expect(out).not.toContain('Save draft');
    expect(out).toContain('is prepared but not submitted');
    expect(out).toContain('Copied to 2 locales: en-US, cs');
    expect(out).toContain('Live rollout: 3.2.0');
    expect(out).toContain('3 of 7');
    expect(out).toContain('Release to all users');
    expect(out).not.toContain('Release now');
  });

  it('awaiting release: Release now (C2 with the version string) and the phased toggle', async () => {
    const out = await appleHtml(FIXTURE_IDS.apple.scanner);
    expect(out).toContain('Release now');
    expect(out).toContain('Type <code');
    expect(out).toContain('1.9.0');
    expect(out).toContain('Disable phased release');
    expect(out).not.toContain('Save draft');
  });

  it('unresolved: per-item state, resolve & resubmit, remove item, edit version', async () => {
    const out = await appleHtml(FIXTURE_IDS.apple.promo);
    expect(out).toContain('Resolve &amp; resubmit');
    expect(out).toContain('Remove item');
    expect(out).toContain('ACCEPTED');
    expect(out).toContain('See Resolution Center');
    expect(out).toContain('Edit version 1.2.0');
  });

  it('first version: What’s New is disabled with a note', async () => {
    const out = await appleHtml(FIXTURE_IDS.apple.kiosk);
    expect(out).toContain("Not available on an app&#x27;s first version");
    expect(out).not.toContain('Save draft');
  });
});
