import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAccountRow, StoreAppRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';
import { registry } from '@/lib/stores/registry';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { createMockWorld, injectFault, mockWorld } from '@/lib/stores/mock/world';
import { refreshApp } from '@/lib/sync/sync-app';
import { insertMember } from '@/test/actors';
import { aBuild, aGroup } from '@/test/builders';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';
import {
  BETA_SUBMISSIONS_PER_DAY,
  NOT_AN_ASC_USER,
  addBuildToGroup,
  addTester,
  betaReviewInfo,
  betaReviewWarnings,
  buildRowActions,
  declareEncryption,
  addTesters,
  encryptionConfirmToken,
  getAppleChannel,
  getAppleChannelList,
  listGroupTesters,
  planGroupSend,
  removeBuildFromGroup,
  removeTester,
  sendBuildToGroup,
  setPublicLink,
  submitBetaReview,
} from './testflight';

const T = FIXTURE_IDS.apple.tickets;
const PUBLIC = FIXTURE_IDS.appleGroups.ticketsPublic;
const TEAM = FIXTURE_IDS.appleGroups.ticketsTeamAllBuilds;
const QA = FIXTURE_IDS.appleGroups.ticketsQa;

let database: AppDb;
let actor: Actor;
let app: StoreAppRow;
let account: StoreAccountRow;

beforeEach(async () => {
  database = createTestDb();
  createMockWorld(undefined, { clock: createFakeClock().now });
  actor = insertMember(database);
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  account = database
    .insert(storeAccounts)
    .values({
      id,
      store: 'apple',
      label: 'Apple',
      keyIdentity: creds.apple.keyId,
      issuerId: creds.apple.issuerId,
      secretEnc: encryptSecret(JSON.stringify({ p8: creds.apple.p8 }), accountSecretAad(id)),
      secretUpdatedAt: new Date(),
    })
    .returning()
    .get();
  const product = database.insert(products).values({ name: 'Tickets' }).returning().get();
  app = database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: account.id, store: 'apple', storeRef: T, name: 'Acme Tickets' })
    .returning()
    .get();
  await refreshApp(app.id, 'schedule');
});

const rows = () => database.select().from(auditLog).all();
const last = () => rows().at(-1);
const world = () => {
  const a = mockWorld().apple[T];
  if (!a) throw new Error('fixture app missing');
  return a;
};

describe('allowedBuildActions is enforced server-side and audited', () => {
  it('adds a build to an external group, audited ok with names in the target', async () => {
    await addBuildToGroup(actor, { storeAppId: app.id, buildId: 'b-t-420', groupId: PUBLIC });
    expect(world().builds.find((b) => b.id === 'b-t-420')?.groupIds).toContain(PUBLIC);
    expect(last()).toMatchObject({ action: 'apple.tf.build_add', outcome: 'ok', userId: actor.id });
    expect(last()?.target).toContain('Public Beta');
    expect(last()?.params).toMatchObject({ buildId: 'b-t-420', groupId: PUBLIC, buildNumber: '420' });
  });

  it('refuses a group that auto-distributes all builds without calling the store', async () => {
    const spy = vi.spyOn(registry.apple(account), 'addBuildToGroup');
    await expect(addBuildToGroup(actor, { storeAppId: app.id, buildId: 'b-t-420', groupId: TEAM })).rejects.toBeInstanceOf(GuardError);
    expect(spy).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ action: 'apple.tf.build_add', outcome: 'error', errorKind: 'guard' });
  });

  it('refuses a build that is already in the group and removing from a group it is not in', async () => {
    await expect(addBuildToGroup(actor, { storeAppId: app.id, buildId: 'b-t-415', groupId: PUBLIC })).rejects.toThrow(/already in this group/);
    await expect(removeBuildFromGroup(actor, { storeAppId: app.id, buildId: 'b-t-420', groupId: PUBLIC })).rejects.toThrow(/not in this group/);
  });

  it('refuses an internal-only build for an external group', async () => {
    const b = world().builds.find((x) => x.id === 'b-t-420');
    if (!b) throw new Error('fixture build missing');
    b.audience = 'INTERNAL_ONLY';
    await expect(addBuildToGroup(actor, { storeAppId: app.id, buildId: 'b-t-420', groupId: PUBLIC })).rejects.toThrow(/internal testing only/);
  });

  it('removes a build from a group', async () => {
    await removeBuildFromGroup(actor, { storeAppId: app.id, buildId: 'b-t-415', groupId: QA });
    expect(world().builds.find((b) => b.id === 'b-t-415')?.groupIds).not.toContain(QA);
    expect(last()).toMatchObject({ action: 'apple.tf.build_remove', outcome: 'ok' });
  });

  it('uses the fresh store state, not the snapshot', async () => {
    // the snapshot still says the build is not in QA; the store says it is
    const b = world().builds.find((x) => x.id === 'b-t-420');
    b?.groupIds.push(QA);
    await expect(addBuildToGroup(actor, { storeAppId: app.id, buildId: 'b-t-420', groupId: QA })).rejects.toThrow(/already in this group/);
  });

  it('submits a build for beta review only when it is in an external group and the precheck is clean', async () => {
    await expect(submitBetaReview(actor, { storeAppId: app.id, buildId: 'b-t-420' })).rejects.toThrow(/not ready for beta review/);
    await addBuildToGroup(actor, { storeAppId: app.id, buildId: 'b-t-420', groupId: PUBLIC });
    await submitBetaReview(actor, { storeAppId: app.id, buildId: 'b-t-420' });
    expect(last()).toMatchObject({ action: 'apple.tf.beta_review_submit', outcome: 'ok' });
  });

  it('refuses beta review while the precheck has blockers, listing them', async () => {
    await addBuildToGroup(actor, { storeAppId: app.id, buildId: 'b-t-420', groupId: PUBLIC });
    world().betaInfoComplete = false;
    const spy = vi.spyOn(registry.apple(account), 'submitBetaReview');
    await expect(submitBetaReview(actor, { storeAppId: app.id, buildId: 'b-t-420' })).rejects.toThrow(/Test information is incomplete/);
    expect(spy).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ outcome: 'error', errorKind: 'guard' });
  });

  it('declares encryption only for a MISSING_EXPORT_COMPLIANCE build', async () => {
    await expect(declareEncryption(actor, { storeAppId: app.id, buildId: 'b-t-420', usesNonExemptEncryption: false })).rejects.toThrow(
      /does not need an export compliance/,
    );
    const b = world().builds.find((x) => x.id === 'b-t-420');
    if (!b) throw new Error('fixture build missing');
    b.internalState = 'MISSING_EXPORT_COMPLIANCE';
    b.usesNonExemptEncryption = null;
    await declareEncryption(actor, { storeAppId: app.id, buildId: 'b-t-420', usesNonExemptEncryption: false });
    expect(world().builds.find((x) => x.id === 'b-t-420')?.usesNonExemptEncryption).toBe(false);
    expect(last()).toMatchObject({ action: 'apple.tf.encryption_declare', outcome: 'ok' });
    expect(last()?.params).toMatchObject({ usesNonExemptEncryption: false });
  });

  it('gives the encryption C2 token from the snapshot build number', async () => {
    expect(await encryptionConfirmToken(app.id, 'b-t-420')).toBe('420');
    expect(await encryptionConfirmToken(app.id, 'nope')).toBeNull();
  });
});

describe('beta review precheck merge (store-adapter.md §1.1)', () => {
  it('merges adapter blockers with snapshot warnings and the audit-log submission count', async () => {
    world().betaInfoComplete = false;
    const clock = createFakeClock();
    // 6 successful beta submissions for this app in the last 24 h
    for (let i = 0; i < BETA_SUBMISSIONS_PER_DAY; i++) {
      database
        .insert(auditLog)
        .values({
          at: new Date(clock.now() - i * 60_000),
          userEmail: actor.email,
          userId: actor.id,
          action: 'apple.tf.beta_review_submit',
          storeAppId: app.id,
          target: 't',
          outcome: 'ok',
        })
        .run();
    }
    const info = await betaReviewInfo(app.id, 'b-t-420', clock.now);
    expect(info.blockers.join(' ')).toMatch(/Test information is incomplete/);
    expect(info.warnings.join(' ')).toMatch(/6 beta review submissions/);
  });

  it('ignores older or failed submissions in the count', async () => {
    const clock = createFakeClock();
    database
      .insert(auditLog)
      .values([
        { at: new Date(clock.now() - 30 * 3_600_000), userEmail: 'x', action: 'apple.tf.beta_review_submit', storeAppId: app.id, target: 't', outcome: 'ok' },
        { at: new Date(clock.now() - 60_000), userEmail: 'x', action: 'apple.tf.beta_review_submit', storeAppId: app.id, target: 't', outcome: 'error' },
      ])
      .run();
    expect((await betaReviewInfo(app.id, 'b-t-420', clock.now)).warnings).toEqual([]);
  });

  it('warns when another build of the same marketing version is already in beta review', () => {
    const target = aBuild({ id: 'b-2', number: '2', marketingVersion: '3.4.0' });
    const other = aBuild({ id: 'b-1', number: '1', marketingVersion: '3.4.0', externalState: 'WAITING_FOR_BETA_REVIEW' });
    const elsewhere = aBuild({ id: 'b-0', number: '0', marketingVersion: '3.3.0', externalState: 'IN_BETA_REVIEW' });
    expect(betaReviewWarnings([target, other, elsewhere], target, 0)).toEqual([expect.stringContaining('Build 1 of version 3.4.0')]);
    expect(betaReviewWarnings([target], target, 0)).toEqual([]);
  });

  it('feeds precheck blockers into the row actions', () => {
    const groups = [aGroup({ id: 'g', name: 'Ext' })];
    const build = aBuild({ groupIds: ['g'], externalState: 'READY_FOR_BETA_SUBMISSION' });
    expect(buildRowActions(build, groups, []).submitBetaReview).toBe(true);
    expect(buildRowActions(build, groups, ['encryption unanswered']).submitBetaReview).toBe(false);
    expect(buildRowActions(build, groups).removeFrom).toHaveLength(1);
  });
});

describe('testers', () => {
  it('refuses a non App Store Connect user for an internal group without writing', async () => {
    const spy = vi.spyOn(registry.apple(account), 'addTester');
    await expect(addTester(actor, { storeAppId: app.id, groupId: QA, email: 'stranger@example.com' })).rejects.toThrow(NOT_AN_ASC_USER);
    expect(spy).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ action: 'apple.tf.tester_add', outcome: 'error', errorKind: 'guard' });
    expect(last()?.target).toContain('stranger@example.com');
  });

  it('adds an App Store Connect user to an internal group', async () => {
    await addTester(actor, { storeAppId: app.id, groupId: QA, email: 'dave@acme.example' });
    expect(world().testers[QA]?.some((t) => t.email === 'dave@acme.example')).toBe(true);
    expect(last()).toMatchObject({ action: 'apple.tf.tester_add', outcome: 'ok' });
  });

  it('skips the precheck when the key may not list users (permission) and adds to an external group without it', async () => {
    injectFault(mockWorld(), { op: 'apple:listTeamUsers', kind: 'permission' });
    const users = vi.spyOn(registry.apple(account), 'listTeamUsers');
    await addTester(actor, { storeAppId: app.id, groupId: QA, email: 'dave@acme.example' });
    expect(users).toHaveBeenCalledTimes(1);
    await addTester(actor, { storeAppId: app.id, groupId: PUBLIC, email: 'new@example.com', firstName: 'N' });
    expect(users).toHaveBeenCalledTimes(1);
    expect(world().testers[PUBLIC]?.some((t) => t.email === 'new@example.com')).toBe(true);
  });

  it('lists testers on demand for a known group only and removes from the group', async () => {
    expect((await listGroupTesters(app.id, PUBLIC)).map((t) => t.email)).toContain('alice@example.com');
    await expect(listGroupTesters(app.id, 'other-group')).rejects.toBeInstanceOf(GuardError);
    await removeTester(actor, { storeAppId: app.id, groupId: PUBLIC, testerId: 'bt-1' });
    expect(world().testers[PUBLIC]?.some((t) => t.id === 'bt-1')).toBe(false);
    expect(last()).toMatchObject({ action: 'apple.tf.tester_remove', outcome: 'ok' });
    expect(rows().every((r) => r.storeAppId === app.id)).toBe(true);
    expect(database.select().from(auditLog).where(eq(auditLog.outcome, 'pending')).all()).toHaveLength(0);
  });
});

const sendInput = (buildId: string, groupId: string) => ({ storeAppId: app.id, buildId, groupId });
const buildOf = (id: string) => {
  const b = world().builds.find((x) => x.id === id);
  if (!b) throw new Error(`fixture build ${id} missing`);
  return b;
};

describe('planGroupSend (pure)', () => {
  const ext = aGroup({ id: 'ext' });
  const int = aGroup({ id: 'int', isInternal: true });
  it('plans add plus review for an external group, add only for an internal one', () => {
    const b = aBuild({ id: 'x', groupIds: [] });
    expect(planGroupSend(b, ext, [])).toEqual({ steps: ['addBuildToGroup', 'submitBetaReview'], refusal: null });
    expect(planGroupSend(b, int, [])).toEqual({ steps: ['addBuildToGroup'], refusal: null });
  });
  it('plans only the review for a build already in the group (resume) and refuses a plain duplicate', () => {
    expect(planGroupSend(aBuild({ groupIds: ['ext'] }), ext, []).steps).toEqual(['submitBetaReview']);
    const inReview = aBuild({ groupIds: ['ext'], externalState: 'IN_BETA_TESTING' });
    expect(planGroupSend(inReview, ext, [])).toEqual({ steps: [], refusal: 'Already in this group' });
  });
  it('never plans a review for a rejected build', () => {
    expect(planGroupSend(aBuild({ externalState: 'BETA_REJECTED' }), ext, []).refusal).toBe('Rejected in Beta App Review');
  });
});

describe('sendBuildToGroup', () => {
  it('adds the build and submits it for Beta App Review in one audited action (external group)', async () => {
    const out = await sendBuildToGroup(actor, sendInput('b-t-420', PUBLIC));
    expect(out).toEqual({ betaReview: 'submitted' });
    expect(buildOf('b-t-420').groupIds).toContain(PUBLIC);
    expect(buildOf('b-t-420').externalState).toBe('WAITING_FOR_BETA_REVIEW');
    const send = rows().filter((r) => r.action === 'apple.tf.build_add');
    expect(send).toHaveLength(1);
    expect(send[0]).toMatchObject({ outcome: 'ok' });
    expect(send[0]?.params).toMatchObject({
      buildId: 'b-t-420',
      version: '3.3.1',
      buildNumber: '420',
      groupId: PUBLIC,
      groupName: 'Public Beta',
      steps: ['addBuildToGroup', 'submitBetaReview'],
      betaReview: 'submitted',
    });
    expect(rows().some((r) => r.action === 'apple.tf.beta_review_submit')).toBe(false);
    expect(send[0]?.progress).toMatchObject({ planned: ['addBuildToGroup', 'submitBetaReview'], done: ['addBuildToGroup', 'submitBetaReview'] });
  });

  it('only adds to an internal group: no review is planned', async () => {
    expect(await sendBuildToGroup(actor, sendInput('b-t-420', QA))).toEqual({ betaReview: 'not_needed' });
    expect(buildOf('b-t-420').groupIds).toContain(QA);
    expect(buildOf('b-t-420').externalState).toBe('READY_FOR_BETA_SUBMISSION');
    expect(last()?.params).toMatchObject({ steps: ['addBuildToGroup'], betaReview: 'not_needed' });
  });

  it('does not resubmit a rejected build and writes nothing', async () => {
    buildOf('b-t-420').externalState = 'BETA_REJECTED';
    const add = vi.spyOn(registry.apple(account), 'addBuildToGroup');
    await expect(sendBuildToGroup(actor, sendInput('b-t-420', PUBLIC))).rejects.toThrow(/Rejected in Beta App Review/);
    expect(add).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ outcome: 'error', errorKind: 'guard' });
  });

  it('refuses the whole action on precheck blockers before the first write', async () => {
    world().betaInfoComplete = false;
    const add = vi.spyOn(registry.apple(account), 'addBuildToGroup');
    const submit = vi.spyOn(registry.apple(account), 'submitBetaReview');
    await expect(sendBuildToGroup(actor, sendInput('b-t-420', PUBLIC))).rejects.toThrow(/Beta review is blocked: .*Test information is incomplete/);
    expect(add).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(buildOf('b-t-420').groupIds).not.toContain(PUBLIC);
    expect(last()).toMatchObject({ action: 'apple.tf.build_add', outcome: 'error', errorKind: 'guard' });
    // an internal group needs no review, so the blockers do not matter there
    await expect(sendBuildToGroup(actor, sendInput('b-t-420', QA))).resolves.toEqual({ betaReview: 'not_needed' });
  });

  it('refuses a second build of a version that is already in Beta App Review', async () => {
    const other = { ...buildOf('b-t-420'), id: 'b-t-421', number: '421', externalState: 'IN_BETA_REVIEW', groupIds: [PUBLIC] };
    world().builds.push(other);
    await expect(sendBuildToGroup(actor, sendInput('b-t-420', PUBLIC))).rejects.toThrow(/Build 421 of version 3.3.1 is already in Beta App Review/);
  });

  it('resumes after a failed submit: progress names the failed step, the next call plans only the submit', async () => {
    injectFault(mockWorld(), { op: 'apple:submitBetaReview', kind: 'unknown' });
    await expect(sendBuildToGroup(actor, sendInput('b-t-420', PUBLIC))).rejects.toThrow();
    expect(buildOf('b-t-420').groupIds).toContain(PUBLIC);
    expect(last()).toMatchObject({ action: 'apple.tf.build_add', outcome: 'error' });
    expect(last()?.progress).toMatchObject({ planned: ['addBuildToGroup', 'submitBetaReview'], done: ['addBuildToGroup'], failedStep: 'submitBetaReview' });
    const add = vi.spyOn(registry.apple(account), 'addBuildToGroup');
    expect(await sendBuildToGroup(actor, sendInput('b-t-420', PUBLIC))).toEqual({ betaReview: 'submitted' });
    expect(add).not.toHaveBeenCalled();
    expect(last()?.params).toMatchObject({ steps: ['submitBetaReview'] });
    expect(buildOf('b-t-420').externalState).toBe('WAITING_FOR_BETA_REVIEW');
  });

  it('refuses a build that is already in the group, an unknown build and an auto-distributing group', async () => {
    await expect(sendBuildToGroup(actor, sendInput('b-t-415', PUBLIC))).rejects.toThrow('Already in this group');
    await expect(sendBuildToGroup(actor, sendInput('nope', PUBLIC))).rejects.toThrow(/newest 200/);
    await expect(sendBuildToGroup(actor, sendInput('b-t-420', TEAM))).rejects.toThrow(/receives all builds/);
    await expect(sendBuildToGroup(actor, sendInput('b-t-420', 'nope'))).rejects.toThrow(/no longer exists/);
  });
});

describe('getAppleChannel / getAppleChannelList', () => {
  it('lists the Apple channel rows of the snapshot', () => {
    const list = getAppleChannelList(app.id);
    expect(list.synced).toBe(true);
    expect(list.rows.map((r) => r.key)).toContain(`apple:group:${PUBLIC}`);
    expect(list.rows.every((r) => r.store === 'apple')).toBe(true);
  });

  it('reads one group fresh: builds with their state, testers and the send picker with reasons', async () => {
    const view = await getAppleChannel(app.id, PUBLIC);
    expect(view.group.name).toBe('Public Beta');
    expect(view.builds.map((b) => b.build.id)).toEqual(['b-t-415']);
    expect(view.builds[0]?.slot.state).toBe('available');
    expect(view.testers?.map((t) => t.email)).toContain('alice@example.com');
    const by = (id: string) => view.candidates.find((c) => c.build.id === id);
    expect(by('b-t-420')).toMatchObject({ steps: ['addBuildToGroup', 'submitBetaReview'], refusal: null });
    expect(by('b-t-420')?.review).toMatchObject({ blockers: [] });
    expect(by('b-t-415')?.refusal).toBe('Already in this group');
    expect(by('b-t-418')?.refusal).toMatch(/internal testing only/);
    expect(by('b-t-360')?.refusal).toMatch(/expired or not processed/);
  });

  it('shows the builds of an all-builds group without a picker, and rejects a foreign group', async () => {
    const view = await getAppleChannel(app.id, TEAM);
    expect(view.candidates).toEqual([]);
    expect(view.builds.length).toBeGreaterThan(0);
    await expect(getAppleChannel(app.id, 'other')).rejects.toBeInstanceOf(GuardError);
  });

  it('reports a failed tester read next to the group instead of failing the page', async () => {
    injectFault(mockWorld(), { op: 'apple:listGroupTesters', kind: 'unknown' });
    const view = await getAppleChannel(app.id, PUBLIC);
    expect(view.testers).toBeNull();
    expect(view.testersError).toBeTruthy();
    expect(view.builds).toHaveLength(1);
  });
});

describe('addTesters (batch)', () => {
  it('adds many testers with one audit row per email, the email only in the target', async () => {
    const res = await addTesters(actor, {
      storeAppId: app.id,
      groupId: PUBLIC,
      testers: [{ email: 'a@example.com' }, { email: 'b@example.com', firstName: 'B', lastName: 'Bee' }],
    });
    expect(res.map((r) => r.status)).toEqual(['ok', 'ok']);
    const added = rows().filter((r) => r.action === 'apple.tf.tester_add');
    expect(added).toHaveLength(2);
    expect(added.map((r) => r.target).join(' ')).toContain('a@example.com');
    expect(JSON.stringify(added.map((r) => r.params))).not.toContain('@example.com');
    expect(world().testers[PUBLIC]?.some((t) => t.email === 'b@example.com')).toBe(true);
  });

  it('refuses non team users of an internal group per item, without calling the store for them', async () => {
    const spy = vi.spyOn(registry.apple(account), 'addTester');
    const res = await addTesters(actor, {
      storeAppId: app.id,
      groupId: QA,
      testers: [{ email: 'dave@acme.example' }, { email: 'stranger@example.com' }, { email: 'qa@acme.example' }],
    });
    expect(res.map((r) => r.status)).toEqual(['ok', 'refused', 'refused']);
    expect(res[1]).toMatchObject({ message: NOT_AN_ASC_USER });
    expect(spy).toHaveBeenCalledTimes(1);
    const refused = rows().filter((r) => r.outcome === 'error');
    expect(refused).toHaveLength(2);
    expect(refused[0]).toMatchObject({ errorKind: 'guard' });
  });

  it('treats a team user whose visible apps are truncated as unknown and lets Apple decide', async () => {
    const user = mockWorld().appleTeam.users.find((u) => u.username === 'qa@acme.example');
    if (!user) throw new Error('fixture user missing');
    user.visibleApps = Array.from({ length: 51 }, (_, i) => ({ id: `other-${i}`, name: null }));
    const res = await addTesters(actor, { storeAppId: app.id, groupId: QA, testers: [{ email: 'qa@acme.example' }] });
    // not refused by the precheck; the mock (Apple) then refuses it with its own 409
    expect(res[0]?.status).toBe('error');
  });

  it('refuses the whole batch for an unknown group (one audit row, nothing added)', async () => {
    await expect(addTesters(actor, { storeAppId: app.id, groupId: 'nope', testers: [{ email: 'a@example.com' }] })).rejects.toThrow(/no longer exists/);
    expect(world().testers.nope).toBeUndefined();
  });
});

describe('setPublicLink', () => {
  const group = () => world().groups.find((g) => g.id === PUBLIC);
  it('disables and enables the link, audited with the patch only', async () => {
    await setPublicLink(actor, { storeAppId: app.id, groupId: PUBLIC, patch: { enabled: false } });
    expect(group()?.publicLinkEnabled).toBe(false);
    expect(last()).toMatchObject({ action: 'apple.tf.public_link_set', outcome: 'ok' });
    expect(last()?.params).toEqual({ groupId: PUBLIC, groupName: 'Public Beta', enabled: false });
    await setPublicLink(actor, { storeAppId: app.id, groupId: PUBLIC, patch: { enabled: true } });
    expect(group()?.publicLink).toMatch(/^https:\/\/testflight\.apple\.com\/join\//);
  });

  it('sets and clears the tester limit', async () => {
    await setPublicLink(actor, { storeAppId: app.id, groupId: PUBLIC, patch: { limitEnabled: true, limit: 25 } });
    expect(group()).toMatchObject({ publicLinkLimitEnabled: true, publicLinkLimit: 25 });
    await setPublicLink(actor, { storeAppId: app.id, groupId: PUBLIC, patch: { limitEnabled: false } });
    expect(group()?.publicLinkLimitEnabled).toBe(false);
  });

  it('refuses an out-of-range limit, an internal group and an unknown group without a store write', async () => {
    const update = vi.spyOn(registry.apple(account), 'updateGroupPublicLink');
    await expect(setPublicLink(actor, { storeAppId: app.id, groupId: PUBLIC, patch: { limitEnabled: true, limit: 0 } })).rejects.toThrow(/1 to 10,000/);
    await expect(setPublicLink(actor, { storeAppId: app.id, groupId: PUBLIC, patch: { limitEnabled: true, limit: 10001 } })).rejects.toThrow(/1 to 10,000/);
    await expect(setPublicLink(actor, { storeAppId: app.id, groupId: QA, patch: { enabled: true } })).rejects.toThrow(/Internal groups have no public link/);
    await expect(setPublicLink(actor, { storeAppId: app.id, groupId: 'nope', patch: { enabled: true } })).rejects.toBeInstanceOf(GuardError);
    expect(update).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ outcome: 'error', errorKind: 'guard' });
  });
});

describe('builds outside the sync read window (the channel page lists them from listBuilds)', () => {
  /** 60 newer usable builds: the fixture builds fall out of the first 50 that readAppState returns */
  const flood = () => {
    for (let i = 0; i < 60; i++) {
      world().builds.push({
        ...aBuild({ id: `b-new-${i}`, number: String(9000 + i), marketingVersion: '9.0.0', externalState: 'IN_BETA_TESTING' }),
        uploadedDate: new Date(Date.UTC(2031, 0, 1, 0, i)).toISOString(),
      });
    }
  };

  it('removes an older build of the group', async () => {
    flood();
    await removeBuildFromGroup(actor, { storeAppId: app.id, buildId: 'b-t-415', groupId: QA });
    expect(buildOf('b-t-415').groupIds).not.toContain(QA);
    expect(last()).toMatchObject({ action: 'apple.tf.build_remove', outcome: 'ok' });
  });

  it('removes an expired build that is still in the group', async () => {
    const b = buildOf('b-t-415');
    b.expired = true;
    b.internalState = 'EXPIRED';
    b.externalState = 'EXPIRED';
    await removeBuildFromGroup(actor, { storeAppId: app.id, buildId: 'b-t-415', groupId: QA });
    expect(buildOf('b-t-415').groupIds).not.toContain(QA);
  });

  it('submits an older build of an external group for beta review (resume after a failed submit)', async () => {
    await addBuildToGroup(actor, { storeAppId: app.id, buildId: 'b-t-420', groupId: PUBLIC });
    flood();
    await submitBetaReview(actor, { storeAppId: app.id, buildId: 'b-t-420', groupId: PUBLIC });
    expect(buildOf('b-t-420').externalState).toBe('WAITING_FOR_BETA_REVIEW');
    expect(last()).toMatchObject({ action: 'apple.tf.beta_review_submit', outcome: 'ok' });
  });

  it('declares export compliance for a build that is not in the snapshot, with its build number as the token', async () => {
    flood();
    await refreshApp(app.id, 'schedule'); // the snapshot now holds only the 50 newest builds
    const b = buildOf('b-t-420');
    b.internalState = 'MISSING_EXPORT_COMPLIANCE';
    b.usesNonExemptEncryption = null;
    expect(await encryptionConfirmToken(app.id, 'b-t-420')).toBe('420');
    await declareEncryption(actor, { storeAppId: app.id, buildId: 'b-t-420', usesNonExemptEncryption: true });
    expect(buildOf('b-t-420').usesNonExemptEncryption).toBe(true);
    expect(last()?.params).toMatchObject({ buildNumber: '420' });
  });
});

describe('getAppleChannel: expired builds', () => {
  it('marks an expired build of the group as expired instead of an unknown state', async () => {
    const b = buildOf('b-t-415');
    b.expired = true;
    b.internalState = 'EXPIRED';
    b.externalState = 'EXPIRED';
    const view = await getAppleChannel(app.id, PUBLIC);
    const row = view.builds.find((x) => x.build.id === 'b-t-415');
    expect(row?.expired).toBe(true);
    expect(row?.slot.hint ?? '').not.toMatch(/Unknown state/);
    expect(getAppleChannelList(app.id).rows.length).toBeGreaterThan(0);
  });
});

describe('beta review submissions through sendBuildToGroup count towards the daily warning', () => {
  it('counts a send that submitted, not a send that only added or whose submit failed', async () => {
    const clock = createFakeClock();
    const at = new Date(clock.now() - 60_000);
    const row = (params: Record<string, unknown>, progress: Record<string, unknown>, outcome: 'ok' | 'error' = 'ok') => ({
      at,
      userEmail: 'x',
      action: 'apple.tf.build_add' as const,
      storeAppId: app.id,
      target: 't',
      outcome,
      params,
      progress,
    });
    const both = ['addBuildToGroup', 'submitBetaReview'];
    database
      .insert(auditLog)
      .values([
        ...Array.from({ length: BETA_SUBMISSIONS_PER_DAY - 1 }, () => row({ betaReview: 'submitted' }, { planned: both, done: both })),
        // the submit went through, a later failure does not matter; counted
        row({ betaReview: 'submitted' }, { planned: ['submitBetaReview'], done: ['submitBetaReview'] }),
        // not counted: internal group, and a submit that failed
        row({ betaReview: 'not_needed' }, { planned: ['addBuildToGroup'], done: ['addBuildToGroup'] }),
        row({ betaReview: 'submitted' }, { planned: both, done: ['addBuildToGroup'], failedStep: 'submitBetaReview' }, 'error'),
      ])
      .run();
    const info = await betaReviewInfo(app.id, 'b-t-420', clock.now);
    expect(info.warnings.join(' ')).toMatch(/6 beta review submissions/);
  });
});

describe('removeTester audit target', () => {
  it('names the tester from the fresh store read, never from the caller', async () => {
    await removeTester(actor, { storeAppId: app.id, groupId: PUBLIC, testerId: 'bt-1' });
    expect(last()?.target).toMatch(/✕ alice@example\.com$/);
  });

  it('falls back to the tester id for a tester without an email (joined by public link)', async () => {
    world().testers[PUBLIC]?.push({ id: 'bt-link', email: null, firstName: null, lastName: null, inviteType: 'PUBLIC_LINK', state: null });
    await removeTester(actor, { storeAppId: app.id, groupId: PUBLIC, testerId: 'bt-link' });
    expect(last()).toMatchObject({ outcome: 'ok' });
    expect(last()?.target).toMatch(/✕ bt-link$/);
  });

  it('refuses a tester that is not in the group, without a store write', async () => {
    const spy = vi.spyOn(registry.apple(account), 'removeTester');
    await expect(removeTester(actor, { storeAppId: app.id, groupId: PUBLIC, testerId: 'nobody' })).rejects.toThrow(/not in this group/);
    expect(spy).not.toHaveBeenCalled();
    expect(last()).toMatchObject({ action: 'apple.tf.tester_remove', outcome: 'error', errorKind: 'guard' });
  });
});
