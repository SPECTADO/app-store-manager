import { beforeEach, describe, expect, it } from 'vitest';
import { GuardError } from '@/lib/actions/result';
import type { Actor } from '@/lib/domain/types';
import { getPlayWizard, sendPlayBuildToProduction, updatePlayRollout } from '@/lib/services/google-release';
import { getDashboard } from '@/lib/services/queries';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { advanceReview } from '@/lib/stores/mock/transitions';
import { refreshApp } from '@/lib/sync/sync-app';
import { insertAdmin, insertMember } from '@/test/actors';
import { type Accounts, type Flow, advanceReviews, auditSince, connectAccounts, linkProduct, startFlow } from './support';

// Flow 6 (testing.md §5): Google production release, hotfix supersede, and a managed-publishing app.
const PKG = FIXTURE_IDS.google;
let flow: Flow;
let admin: Actor;
let member: Actor;
let accounts: Accounts;

beforeEach(async () => {
  flow = startFlow();
  admin = insertAdmin(flow.database);
  member = insertMember(flow.database);
  accounts = await connectAccounts(admin);
});

const production = (pkg: string) =>
  flow.world.google[pkg]?.tracks
    .find((t) => t.track === 'production')
    ?.releases.map((r) => [r.versionCodes.join(','), r.status, r.userFraction ?? null]);

const productionRow = () =>
  getDashboard(flow.clock.now())
    .find((r) => r.name === 'Tickets')
    ?.google?.channels.find((c) => c.key === 'google:track:production');

describe('flow 6: Google release', () => {
  it('staged 10 % → in review → approved → 50 % → halt → hotfix supersede (C2) → approved → complete', async () => {
    const p = await linkProduct(admin, accounts, 'Tickets', { google: PKG.tickets });
    const id = p.google?.id ?? '';
    const since = auditSince(flow.database, 0).length;

    let wizard = await getPlayWizard(id);
    expect(wizard.stage).toBe('rolling_out');
    await sendPlayBuildToProduction(member, id, {
      versionCode: '335',
      releaseName: '3.4.0',
      notes: 'New seat map',
      mode: 'staged',
      percent: 10,
      expectSuperseded: wizard.expectSuperseded,
      confirm: PKG.tickets,
    });
    expect((await getPlayWizard(id)).stage).toBe('in_review');
    expect(productionRow()).toMatchObject({ current: { build: '320' }, next: { build: '335', state: 'in_review' } });

    advanceReviews(flow, 2);
    expect((await getPlayWizard(id)).stage).toBe('rolling_out');
    await updatePlayRollout(member, id, { versionCodes: ['335'], op: 'set_fraction', percent: 50 });
    await updatePlayRollout(member, id, { versionCodes: ['335'], op: 'halt' });
    wizard = await getPlayWizard(id);
    expect(wizard).toMatchObject({ stage: 'halted', expectSuperseded: ['335'] });
    expect(wizard.dryRun.superseded.map((r) => r.description)).toEqual(['3.4.0 (335), halted at 50 %']);

    // hotfix: the halted release is superseded, so the typed package name is required, then the halted release is superseded and 320 stays live
    const hotfix = { versionCode: '336', releaseName: '3.4.1', mode: 'staged' as const, percent: 20, expectSuperseded: wizard.expectSuperseded };
    await expect(sendPlayBuildToProduction(member, id, { ...hotfix, confirm: 'com.acme' })).rejects.toBeInstanceOf(GuardError);
    await sendPlayBuildToProduction(member, id, { ...hotfix, confirm: PKG.tickets });
    expect(production(PKG.tickets)).toEqual([
      ['320', 'completed', null],
      ['336', 'inProgress', 0.2],
    ]);

    advanceReviews(flow, 2); // a release in review blocks every commit: approve before completing
    await updatePlayRollout(member, id, { versionCodes: ['336'], op: 'complete', confirm: PKG.tickets });
    expect(production(PKG.tickets)).toEqual([['336', 'completed', null]]);
    expect(await getPlayWizard(id)).toMatchObject({ stage: 'idle', allowed: ['startRelease'] });

    const cell = getDashboard(flow.clock.now()).find((r) => r.name === 'Tickets')?.google;
    expect(cell?.channels.find((c) => c.key === 'google:track:production')).toMatchObject({
      state: 'available',
      current: { build: '336', state: 'available' },
      next: null,
    });

    expect(
      auditSince(flow.database, since).map((r) => [r.action, r.outcome, r.errorKind, (r.params as { op?: string }).op ?? null]),
    ).toEqual([
      ['google.release.submit', 'ok', null, null],
      ['google.release.rollout', 'ok', null, 'set_fraction'],
      ['google.release.rollout', 'ok', null, 'halt'],
      ['google.release.submit', 'error', 'guard', null],
      ['google.release.submit', 'ok', null, null],
      ['google.release.rollout', 'ok', null, 'complete'],
    ]);
  });

  it('managed publishing: an approved release ends at approved_unpublished with no action available', async () => {
    const p = await linkProduct(admin, accounts, 'Scanner', { google: PKG.scanner });
    const id = p.google?.id ?? '';
    expect((await getPlayWizard(id)).managedPublishing).toBe('on'); // inferred by the first sync

    advanceReview(flow.world, 'google', PKG.scanner); // the seeded 1.9.0 is published in Play Console
    await refreshApp(id, 'schedule');
    let wizard = await getPlayWizard(id);
    expect(wizard.stage).toBe('idle');

    // nothing is superseded on an idle track: no typed package name is needed any more (design §4.4)
    expect(wizard.expectSuperseded).toEqual([]);
    await sendPlayBuildToProduction(member, id, { versionCode: '192', mode: 'full', expectSuperseded: wizard.expectSuperseded });
    advanceReviews(flow, 2);
    wizard = await getPlayWizard(id);
    expect(wizard).toMatchObject({ stage: 'approved_unpublished', allowed: [], pending: { key: '192', lifecycle: 'APPROVED_NOT_PUBLISHED' } });
    await expect(
      updatePlayRollout(member, id, { versionCodes: ['192'], op: 'complete', confirm: PKG.scanner }),
    ).rejects.toBeInstanceOf(GuardError);
  });
});
