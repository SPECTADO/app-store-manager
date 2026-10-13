import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAppleWizardView } from '@/lib/services/apple-release';
import { buildPlayWizardView } from '@/lib/services/google-release';
import { IN_REVIEW_MESSAGE } from '@/lib/stores/errors';
import { createMockAppleStore } from '@/lib/stores/mock/apple';
import { FIXTURE_IDS, type MockWorld, seedFixture } from '@/lib/stores/mock/fixture';
import { createMockGoogleStore } from '@/lib/stores/mock/google';
import { createMockWorld } from '@/lib/stores/mock/world';
import { createFakeClock } from '@/test/fake-clock';

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { AppleWizard } from './apple-wizard';
import { PlayWizard } from './play-wizard';

let world: MockWorld;

beforeEach(() => {
  world = createMockWorld(seedFixture(), { clock: createFakeClock().now });
});

async function appleHtml(appId: string): Promise<string> {
  const store = createMockAppleStore({ credentials: { keyId: 'MOCK000001' }, world });
  const view = buildAppleWizardView(await store.getReleaseContext(appId), {
    storeAppId: 's1',
    productId: 'p1',
    productName: 'Product',
    appName: 'App',
    appId,
  });
  return renderToStaticMarkup(h(AppleWizard, { view }));
}

async function playHtml(pkg: string): Promise<string> {
  const store = createMockGoogleStore({ credentials: { clientEmail: 'mock@example.com' }, accountId: 'a1', world });
  const view = buildPlayWizardView(await store.getReleaseContext(pkg), {
    storeAppId: 's1',
    productId: 'p1',
    productName: 'Product',
    appName: 'App',
    packageName: pkg,
    managedPublishing: 'on',
    versionLabels: {},
  });
  return renderToStaticMarkup(h(PlayWizard, { view }));
}

describe('Apple wizard renders only the allowed actions', () => {
  it('draft with a live phased rollout: draft form, submit, and the rollout panel', async () => {
    const out = await appleHtml(FIXTURE_IDS.apple.tickets);
    expect(out).toContain('Save draft');
    expect(out).toContain('Submit for review');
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
  });
});

describe('Play wizard renders only the allowed actions', () => {
  it('rolling out: increase / halt / complete and the replace form with the dry-run', async () => {
    const out = await playHtml(FIXTURE_IDS.google.tickets);
    expect(out).toContain('Increase rollout');
    expect(out).toContain('Halt rollout');
    expect(out).toContain('Complete rollout (100 %)');
    expect(out).toContain('Replace with a new release');
    expect(out).toContain('Replaces 3.3.0 (330), rolling out at 20 %');
    expect(out).toContain('Managed publishing');
    expect(out).not.toContain('Resume rollout');
  });

  it('halted with a fraction: resume, complete and a hotfix form; no halt', async () => {
    const out = await playHtml(FIXTURE_IDS.google.wallet);
    expect(out).toContain('Resume rollout');
    expect(out).toContain('Replace with a hotfix release');
    expect(out).not.toContain('Halt rollout');
  });

  it('in review and approved-unpublished: Console guidance, no button', async () => {
    const kiosk = await playHtml(FIXTURE_IDS.google.kiosk);
    expect(kiosk).toContain(IN_REVIEW_MESSAGE);
    const scanner = await playHtml(FIXTURE_IDS.google.scanner);
    expect(scanner).toContain('awaiting manual publish in Play Console');
    for (const out of [kiosk, scanner]) {
      expect(out).toContain('Open Play Console');
      expect(out).not.toContain('Submit release');
      expect(out).not.toContain('Increase rollout');
      expect(out).not.toContain('<button type="submit"');
    }
  });
});
