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

import { AppleProduction } from './apple-production';

let world: MockWorld;

beforeEach(() => {
  world = createMockWorld(seedFixture(), { clock: createFakeClock().now });
});

async function html(appId: string): Promise<string> {
  const store = createMockAppleStore({ credentials: { keyId: 'MOCK000001' }, world });
  const view = buildAppleProductionView(await store.getReleaseContext(appId), {
    storeAppId: 's1',
    productId: 'p1',
    productName: 'Product',
    appName: 'Acme',
    appId,
  });
  return renderToStaticMarkup(h(AppleProduction, { view }));
}

/** The <input> element of a picker row, found by its aria-label. */
function inputOf(out: string, label: string): string {
  const m = out.match(new RegExp(`<input[^>]*aria-label="${label}"[^>]*>`));
  if (!m) throw new Error(`no input labelled ${label}`);
  return m[0];
}

describe('Apple production page', () => {
  it('Tickets: live card, prepared note, build picker with reasons, the dialog lists the planned steps', async () => {
    const out = await html(FIXTURE_IDS.apple.tickets);
    expect(out).toContain('Acme: live on the App Store');
    expect(out).toContain('3.2.0');
    expect(out).toContain('Rolling out');
    expect(out).toContain('day 3 of 7');
    expect(out).toContain('is prepared but not submitted. Send to review continues from there.');
    // build picker: the processing build is disabled with its reason, the draft's own build is picked
    expect(out).toContain('Still processing');
    expect(out).toContain('Used by version 3.2.0');
    expect(out).toContain('Internal-only build');
    expect(inputOf(out, 'Build 430')).toContain('disabled');
    expect(inputOf(out, 'Build 400')).toContain('disabled');
    expect(inputOf(out, 'Build 420')).toContain('checked');
    expect(inputOf(out, 'Build 420')).not.toContain('disabled');
    // read-only version of the picked build
    expect(out).toContain('read-only');
    expect(out).toContain('<strong>3.3.1</strong>');
    // the single C1 dialog with the steps
    expect(out).toContain('Send to review');
    expect(out).toContain('Planned steps');
    expect(out).toContain('Submit for review');
    expect(out).toContain('Phased release');
    // no version field, no old draft form or submit button
    expect(out).not.toContain('Save draft');
    expect(out).not.toContain('name="versionString"');
    // the rollout controls of the live version stay
    expect(out).toContain('Live rollout: 3.2.0');
    expect(out).toContain('Release to all users');
  });

  it('awaiting release: Release now and the phased toggle stay, no send form', async () => {
    const out = await html(FIXTURE_IDS.apple.scanner);
    expect(out).toContain('Release now');
    expect(out).toContain('Disable phased release');
    expect(out).not.toContain('Planned steps');
    expect(out).not.toContain('Save draft');
  });

  it('unresolved: the existing controls and the edit form (the only place of the draft form)', async () => {
    const out = await html(FIXTURE_IDS.apple.promo);
    expect(out).toContain('Resolve &amp; resubmit');
    expect(out).toContain('Remove item');
    expect(out).toContain('Cancel submission');
    expect(out).toContain('Edit version 1.2.0');
    expect(out).toContain('Save draft');
    expect(out).not.toContain('Planned steps');
  });

  it('first version without a live history: What’s New is disabled with a note, nothing live yet', async () => {
    const out = await html(FIXTURE_IDS.apple.kiosk);
    expect(out).toContain('No version has been released on the App Store yet.');
    expect(out).toContain("Not available on an app&#x27;s first version");
    expect(out).not.toContain('Save draft');
  });
});
