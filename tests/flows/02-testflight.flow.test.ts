import { beforeEach, describe, expect, it } from 'vitest';
import { GuardError } from '@/lib/actions/result';
import type { Actor } from '@/lib/domain/types';
import { getDashboard } from '@/lib/services/queries';
import {
  NOT_AN_ASC_USER,
  addTester,
  listGroupTesters,
  removeBuildFromGroup,
  removeTester,
  sendBuildToGroup,
} from '@/lib/services/testflight';
import { StoreError } from '@/lib/stores/errors';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { advanceReview } from '@/lib/stores/mock/transitions';
import { injectFault } from '@/lib/stores/mock/world';
import { refreshApp } from '@/lib/sync/sync-app';
import { insertAdmin, insertMember } from '@/test/actors';
import { type Flow, type LinkedProduct, auditSince, connectAccounts, linkProduct, startFlow, storeCalls } from './support';

// Flow 2 (testing.md §5): TestFlight build and tester moves, through the services a member's actions call.
let flow: Flow;
let member: Actor;
let scanner: LinkedProduct;
let tickets: LinkedProduct;
let setupRows: number;

beforeEach(async () => {
  flow = startFlow();
  const admin = insertAdmin(flow.database);
  member = insertMember(flow.database);
  const accounts = await connectAccounts(admin);
  scanner = await linkProduct(admin, accounts, 'Scanner', { apple: FIXTURE_IDS.apple.scanner });
  tickets = await linkProduct(admin, accounts, 'Tickets', { apple: FIXTURE_IDS.apple.tickets });
  setupRows = auditSince(flow.database, 0).length;
});

const appId = (p: LinkedProduct) => p.apple?.id ?? '';
const scannerCell = () => getDashboard(flow.clock.now()).find((r) => r.name === 'Scanner')?.apple;
const external = () => scannerCell()?.channels.find((c) => c.key === 'apple:group:bg-s-ext');

describe('flow 2: TestFlight', () => {
  it('send to an external group submits beta review in the same audit row → approved → the channel is available; remove empties it', async () => {
    expect(external()).toMatchObject({ kind: 'testflight_external', state: 'empty', current: null });

    expect(await sendBuildToGroup(member, { storeAppId: appId(scanner), buildId: 'b-s-190', groupId: 'bg-s-ext' })).toEqual({
      betaReview: 'submitted',
    });
    expect(external()).toMatchObject({ state: 'waiting_for_review', current: { build: '190', state: 'waiting_for_review' } });

    advanceReview(flow.world, 'apple', FIXTURE_IDS.apple.scanner, 'approve');
    await refreshApp(appId(scanner), 'schedule'); // 'manual' would be throttled (30 s)
    expect(external()).toMatchObject({ state: 'available', current: { version: '1.9.0', build: '190', state: 'available' } });

    await removeBuildFromGroup(member, { storeAppId: appId(scanner), buildId: 'b-s-190', groupId: 'bg-s-ext' });
    expect(external()).toMatchObject({ state: 'empty', current: null });

    const rows = auditSince(flow.database, setupRows);
    expect(rows.map((r) => [r.action, r.outcome])).toEqual([
      ['apple.tf.build_add', 'ok'], // one row: add and beta review together
      ['apple.tf.build_remove', 'ok'],
    ]);
    expect(rows[0]).toMatchObject({ userId: member.id, target: "Scanner · TestFlight 'External Testers' ← 1.9.0 (190)" });
    expect(rows[0]?.params).toMatchObject({ steps: ['addBuildToGroup', 'submitBetaReview'], betaReview: 'submitted' });
    expect(storeCalls(flow.world, 'apple', 'submitBetaReview')).toBe(1);
  });

  it('an injected beta-review fault leaves the row in error with failedStep; the second call submits only', async () => {
    injectFault(flow.world, { op: 'apple:submitBetaReview', kind: 'transient' });
    const input = { storeAppId: appId(scanner), buildId: 'b-s-190', groupId: 'bg-s-ext' };
    await expect(sendBuildToGroup(member, input)).rejects.toBeInstanceOf(StoreError);

    const failed = auditSince(flow.database, setupRows);
    expect(failed).toMatchObject([{ action: 'apple.tf.build_add', outcome: 'error', errorKind: 'transient' }]);
    expect(failed[0]?.progress).toMatchObject({ planned: ['addBuildToGroup', 'submitBetaReview'], done: ['addBuildToGroup'], failedStep: 'submitBetaReview' });
    expect(storeCalls(flow.world, 'apple', 'addBuildToGroup')).toBe(1);

    expect(await sendBuildToGroup(member, input)).toEqual({ betaReview: 'submitted' });
    expect(storeCalls(flow.world, 'apple', 'addBuildToGroup')).toBe(1); // not added twice
    const rows = auditSince(flow.database, setupRows);
    expect(rows.map((r) => r.outcome)).toEqual(['error', 'ok']);
    expect(rows[1]?.params).toMatchObject({ steps: ['submitBetaReview'] });
  });

  it('sending a build to a group it is already in is refused before any write', async () => {
    await expect(
      sendBuildToGroup(member, { storeAppId: appId(tickets), buildId: 'b-t-415', groupId: FIXTURE_IDS.appleGroups.ticketsPublic }),
    ).rejects.toBeInstanceOf(GuardError);
    expect(storeCalls(flow.world, 'apple', 'addBuildToGroup')).toBe(0);
    expect(auditSince(flow.database, setupRows)).toMatchObject([{ action: 'apple.tf.build_add', outcome: 'error', errorKind: 'guard' }]);
  });

  it('tester add / remove inside an existing group; a non-ASC user is refused for an internal group before any write', async () => {
    const id = appId(tickets);
    const publicGroup = FIXTURE_IDS.appleGroups.ticketsPublic;
    await addTester(member, { storeAppId: id, groupId: publicGroup, email: 'new.tester@example.com', firstName: 'New' });
    const added = (await listGroupTesters(id, publicGroup)).find((t) => t.email === 'new.tester@example.com');
    expect(added).toBeTruthy();

    await removeTester(member, { storeAppId: id, groupId: publicGroup, testerId: added?.id ?? '', email: added?.email ?? '' });
    expect((await listGroupTesters(id, publicGroup)).some((t) => t.email === 'new.tester@example.com')).toBe(false);

    const before = storeCalls(flow.world, 'apple', 'addTester');
    await expect(
      addTester(member, { storeAppId: id, groupId: FIXTURE_IDS.appleGroups.ticketsQa, email: 'stranger@example.com' }),
    ).rejects.toThrow(NOT_AN_ASC_USER);
    expect(storeCalls(flow.world, 'apple', 'addTester')).toBe(before);
    // an ASC user may join the internal group
    await addTester(member, { storeAppId: id, groupId: FIXTURE_IDS.appleGroups.ticketsQa, email: 'dave@acme.example' });

    const rows = auditSince(flow.database, setupRows);
    expect(rows.map((r) => [r.action, r.outcome, r.errorKind])).toEqual([
      ['apple.tf.tester_add', 'ok', null],
      ['apple.tf.tester_remove', 'ok', null],
      ['apple.tf.tester_add', 'error', 'guard'],
      ['apple.tf.tester_add', 'ok', null],
    ]);
    // the tester email is the audit target (BRIEF decision), never a param
    expect(rows[0]?.target).toContain('new.tester@example.com');
    expect(JSON.stringify(rows.map((r) => r.params))).not.toContain('@');
  });
});
