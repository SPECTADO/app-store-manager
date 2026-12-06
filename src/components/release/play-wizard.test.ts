import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPlayWizardView } from '@/lib/services/google-release';
import { IN_REVIEW_MESSAGE } from '@/lib/stores/errors';
import { type MockWorld, FIXTURE_IDS, seedFixture } from '@/lib/stores/mock/fixture';
import { createMockGoogleStore } from '@/lib/stores/mock/google';
import { createMockWorld } from '@/lib/stores/mock/world';
import { createFakeClock } from '@/test/fake-clock';

vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { PlayWizard } from './play-wizard';

let world: MockWorld;

beforeEach(() => {
  world = createMockWorld(seedFixture(), { clock: createFakeClock().now });
});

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
