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
import { aBuild } from '@/test/builders';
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
  encryptionConfirmToken,
  listGroupTesters,
  removeBuildFromGroup,
  removeTester,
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

  it('gives the encryption C2 token from the snapshot build number', () => {
    expect(encryptionConfirmToken(app.id, 'b-t-420')).toBe('420');
    expect(encryptionConfirmToken(app.id, 'nope')).toBeNull();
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
    const groups = [{ id: 'g', name: 'Ext', isInternal: false, hasAccessToAllBuilds: false, publicLinkEnabled: false, publicLink: null }];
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
    injectFault(mockWorld(), { op: 'apple:findAscUser', kind: 'permission' });
    const find = vi.spyOn(registry.apple(account), 'findAscUser');
    await addTester(actor, { storeAppId: app.id, groupId: QA, email: 'dave@acme.example' });
    expect(find).toHaveBeenCalledTimes(1);
    await addTester(actor, { storeAppId: app.id, groupId: PUBLIC, email: 'new@example.com', firstName: 'N' });
    expect(find).toHaveBeenCalledTimes(1);
    expect(world().testers[PUBLIC]?.some((t) => t.email === 'new@example.com')).toBe(true);
  });

  it('lists testers on demand for a known group only and removes from the group', async () => {
    expect((await listGroupTesters(app.id, PUBLIC)).map((t) => t.email)).toContain('alice@example.com');
    await expect(listGroupTesters(app.id, 'other-group')).rejects.toBeInstanceOf(GuardError);
    await removeTester(actor, { storeAppId: app.id, groupId: PUBLIC, testerId: 'bt-1', email: 'alice@example.com' });
    expect(world().testers[PUBLIC]?.some((t) => t.id === 'bt-1')).toBe(false);
    expect(last()).toMatchObject({ action: 'apple.tf.tester_remove', outcome: 'ok' });
    expect(rows().every((r) => r.storeAppId === app.id)).toBe(true);
    expect(database.select().from(auditLog).where(eq(auditLog.outcome, 'pending')).all()).toHaveLength(0);
  });
});
