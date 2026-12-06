import { beforeEach, describe, expect, it } from 'vitest';
import type { Actor } from '@/lib/domain/types';
import { NOW_IN_USE, expireAppleBuilds, getAppleBuilds } from '@/lib/services/builds';
import { getDashboard } from '@/lib/services/queries';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { insertAdmin, insertMember } from '@/test/actors';
import { type Flow, type LinkedProduct, auditSince, connectAccounts, linkProduct, startFlow, storeCalls } from './support';

// Flow 11 (design v2-rework §7.3): the Apple builds list and the bulk expire (an admin-only batch, one audit row per build).
let flow: Flow;
let admin: Actor;
let member: Actor;
let tickets: LinkedProduct;
let setupRows: number;

beforeEach(async () => {
  flow = startFlow();
  admin = insertAdmin(flow.database);
  member = insertMember(flow.database);
  tickets = await linkProduct(admin, await connectAccounts(admin), 'Tickets', { apple: FIXTURE_IDS.apple.tickets });
  setupRows = auditSince(flow.database, 0).length;
});

const id = () => tickets.apple?.id ?? '';
const world = () => {
  const app = flow.world.apple[FIXTURE_IDS.apple.tickets];
  if (!app) throw new Error('fixture app missing');
  return app;
};
const buildOf = (buildId: string) => {
  const b = world().builds.find((x) => x.id === buildId);
  if (!b) throw new Error(`fixture build ${buildId} missing`);
  return b;
};
const expire = (buildIds: string[], confirmInUseIds: string[] = [], actor: Actor = admin) =>
  expireAppleBuilds(actor, { storeAppId: id(), buildIds, confirmInUseIds, confirm: `expire ${buildIds.length}` });
const publicBeta = () =>
  getDashboard(flow.clock.now())
    .find((r) => r.name === 'Tickets')
    ?.apple?.channels.find((c) => c.key === 'apple:group:bg-t-public');

/** 418 (valid, internal only) with no group use: a freely expirable build. */
function makeFree(): void {
  const team = world().groups.find((g) => g.id === 'bg-t-team');
  if (team) team.hasAccessToAllBuilds = false;
  buildOf('b-t-418').groupIds = [];
}

describe('flow 11: builds list and bulk expire', () => {
  it('the list shows processing, invalid and expired builds next to the valid ones', async () => {
    const { rows, truncated } = await getAppleBuilds(id());
    expect(truncated).toBe(false);
    const by = (buildId: string) => rows.find((r) => r.build.id === buildId);
    expect(by('b-t-430')?.expire.refusal).toBe('not_processed'); // processing
    expect(by('b-t-355')?.expire.refusal).toBe('not_processed'); // invalid
    expect(by('b-t-360')?.expire.refusal).toBe('already_expired');
    expect(by('b-t-400')?.expire.refusal).toBe('live_version');
    expect(by('b-t-415')?.expire.refusal).toBeNull();
    expect(by('b-t-415')?.expire.confirmReasons.length).toBeGreaterThan(0);
  });

  it('three builds at once: one ok, one refused (live version), one in use refused until confirmed; one audit row each', async () => {
    makeFree();
    const publicBefore = publicBeta();
    expect(publicBefore).toMatchObject({ state: 'available', current: { build: '415' } });

    const first = await expire(['b-t-418', 'b-t-400', 'b-t-415']);
    expect(first.map((r) => [r.item, r.status])).toEqual([
      ['b-t-418', 'ok'],
      ['b-t-400', 'refused'],
      ['b-t-415', 'refused'],
    ]);
    expect(first[1]).toMatchObject({ message: expect.stringMatching(/live version/) });
    expect(first[2]).toMatchObject({ message: NOW_IN_USE });
    expect(storeCalls(flow.world, 'apple', 'expireBuild')).toBe(1);
    expect(buildOf('b-t-415').expired).toBe(false);

    // the same build, now confirmed
    const second = await expire(['b-t-415'], ['b-t-415']);
    expect(second.map((r) => r.status)).toEqual(['ok']);
    expect(buildOf('b-t-415').expired).toBe(true);
    expect(storeCalls(flow.world, 'apple', 'expireBuild')).toBe(2);

    const rows = auditSince(flow.database, setupRows).filter((r) => r.action === 'apple.build.expire');
    expect(rows.map((r) => [r.outcome, r.errorKind])).toEqual([
      ['ok', null],
      ['error', 'guard'],
      ['error', 'guard'],
      ['ok', null],
    ]);
    expect(rows.every((r) => r.userId === admin.id)).toBe(true);
    expect(rows[3]?.params).toMatchObject({ buildId: 'b-t-415', confirmedInUse: true });
    expect(rows[0]?.params).toMatchObject({ buildId: 'b-t-418', confirmedInUse: false });

    // an expired build leaves the channel row (the batch refreshed the snapshot)
    const publicAfter = publicBeta();
    expect(publicAfter?.current?.build).not.toBe('415');
  });

  it('a build in Beta App Review is refused', async () => {
    makeFree();
    const b = buildOf('b-t-418');
    b.externalState = 'IN_BETA_REVIEW';
    b.betaReview = { state: 'IN_REVIEW', submittedDate: b.uploadedDate };
    const [r] = await expire(['b-t-418']);
    expect(r).toMatchObject({ status: 'refused', message: expect.stringMatching(/Beta App Review/) });
    expect(buildOf('b-t-418').expired).toBe(false);
    expect(storeCalls(flow.world, 'apple', 'expireBuild')).toBe(0);
  });

  it('a member cannot expire: refused before any store call or audit row', async () => {
    makeFree();
    await expect(expire(['b-t-418'], [], member)).rejects.toThrow(/Administrators only/);
    expect(storeCalls(flow.world, 'apple', 'expireBuild')).toBe(0);
    expect(auditSince(flow.database, setupRows)).toEqual([]);
  });
});
