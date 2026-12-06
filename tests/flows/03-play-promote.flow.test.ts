import { beforeEach, describe, expect, it } from 'vitest';
import { GuardError } from '@/lib/actions/result';
import type { Actor } from '@/lib/domain/types';
import { getPromoteContext, getTrackTesters, previewPromote, promoteToTrack } from '@/lib/services/play-tracks';
import { getDashboard } from '@/lib/services/queries';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { insertAdmin, insertMember } from '@/test/actors';
import { type Flow, type LinkedProduct, auditSince, connectAccounts, linkProduct, startFlow, storeCalls } from './support';

// Flow 3 (testing.md §5): promote a build to a Play testing track with the planner dry-run.
let flow: Flow;
let member: Actor;
let tickets: LinkedProduct;
let setupRows: number;

beforeEach(async () => {
  flow = startFlow();
  const admin = insertAdmin(flow.database);
  member = insertMember(flow.database);
  tickets = await linkProduct(admin, await connectAccounts(admin), 'Tickets', { google: FIXTURE_IDS.google.tickets });
  setupRows = auditSince(flow.database, 0).length;
});

const storeAppId = () => tickets.google?.id ?? '';
const cell = () => getDashboard(flow.clock.now()).find((r) => r.name === 'Tickets')?.google;
const beta = () => cell()?.channels.find((c) => c.key === 'google:track:beta');

describe('flow 3: Play promote to a testing track', () => {
  it('promotes 335 from internal to beta (open testing): the open-testing channel row shows 335', async () => {
    expect(beta()).toMatchObject({ name: 'Open testing', state: 'available', current: { build: '331' } });
    const ctx = await getPromoteContext(storeAppId());
    expect(ctx.targets).toEqual(expect.arrayContaining(['beta', 'alpha', 'internal']));
    expect(ctx.targets).not.toContain('production');
    expect(ctx.candidates.map((c) => c.versionCode)).toContain('335');

    const review = await previewPromote({ storeAppId: storeAppId(), versionCode: '335', track: 'beta' });
    expect(review.candidate).toMatchObject({ versionCode: '335' });
    expect(storeCalls(flow.world, 'google', 'promote')).toBe(0); // the dry-run writes nothing

    await promoteToTrack(member, { storeAppId: storeAppId(), versionCode: '335', track: 'beta', expectSuperseded: review.supersededKeys });
    expect(beta()).toMatchObject({ state: 'available', current: { build: '335' } });

    expect(auditSince(flow.database, setupRows)).toMatchObject([
      {
        action: 'google.track.promote',
        outcome: 'ok',
        userId: member.id,
        target: "Tickets · Play 'beta' ← versionCode 335",
        params: { track: 'beta', versionCode: '335' },
      },
    ]);
  });

  it('production and unknown builds are refused before any commit; tester groups are read on demand', async () => {
    await expect(previewPromote({ storeAppId: storeAppId(), versionCode: '335', track: 'production' })).rejects.toBeInstanceOf(GuardError);
    await expect(
      promoteToTrack(member, { storeAppId: storeAppId(), versionCode: '999', track: 'beta', expectSuperseded: [] }),
    ).rejects.toBeInstanceOf(GuardError);
    expect(storeCalls(flow.world, 'google', 'promote')).toBe(0);
    expect(auditSince(flow.database, setupRows)).toMatchObject([{ outcome: 'error', errorKind: 'guard' }]);

    expect(await getTrackTesters(storeAppId(), 'beta')).toEqual({ googleGroups: ['acme-public-beta@googlegroups.com'] });
  });
});
