import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAppRow } from '@/db/schema';
import { idleResult } from '@/lib/actions/result';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { createMockWorld, mockWorld } from '@/lib/stores/mock/world';
import { refreshApp } from '@/lib/sync/sync-app';
import { insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import { createFakeClock } from '@/test/fake-clock';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import {
  addTestersAction,
  declareEncryptionAction,
  removeBuildFromGroupAction,
  removeTesterAction,
  sendBuildToGroupAction,
  setPublicLinkAction,
  submitBetaReviewAction,
} from './actions';
import { MAX_TESTERS_PER_ADD, parseTesterLines } from './parse-testers';

const PUBLIC = FIXTURE_IDS.appleGroups.ticketsPublic;
const QA = FIXTURE_IDS.appleGroups.ticketsQa;

const form = (o: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};

let database: AppDb;
let apple: StoreAppRow;

beforeEach(async () => {
  jar = {};
  database = createTestDb();
  createMockWorld(undefined, { clock: createFakeClock().now });
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  const acc = database
    .insert(storeAccounts)
    .values({
      id,
      store: 'apple',
      label: 'apple',
      keyIdentity: creds.apple.keyId,
      issuerId: creds.apple.issuerId,
      secretEnc: encryptSecret(JSON.stringify({ p8: creds.apple.p8 }), accountSecretAad(id)),
      secretUpdatedAt: new Date(),
    })
    .returning()
    .get();
  const product = database.insert(products).values({ name: 'apple' }).returning().get();
  apple = database
    .insert(storeApps)
    .values({ productId: product.id, storeAccountId: acc.id, store: 'apple', storeRef: FIXTURE_IDS.apple.tickets, name: 'apple' })
    .returning()
    .get();
  await refreshApp(apple.id, 'schedule');
  const user = insertMember(database);
  jar[sessionCookieName()] = createSession(user.id).token;
});

async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return ((e as { digest?: string }).digest ?? '').split(';')[2] ?? '';
  }
  return '';
}

const world = () => {
  const a = mockWorld().apple[FIXTURE_IDS.apple.tickets];
  if (!a) throw new Error('fixture app missing');
  return a;
};
const audits = () => database.select().from(auditLog).all();

describe('every action requires a session', () => {
  it('redirects to /login without one', async () => {
    jar = {};
    const base = { storeAppId: apple.id, groupId: PUBLIC, buildId: 'b-t-420' };
    for (const action of [
      sendBuildToGroupAction,
      removeBuildFromGroupAction,
      submitBetaReviewAction,
      declareEncryptionAction,
      addTestersAction,
      removeTesterAction,
      setPublicLinkAction,
    ]) {
      expect(await redirectOf(action(idleResult, form(base)))).toBe('/login');
    }
    expect(audits()).toHaveLength(0);
  });
});

describe('parseTesterLines', () => {
  it('splits on newlines and semicolons, reads names, trims and deduplicates case-insensitively', () => {
    const out = parseTesterLines('a@example.com, Ann, Lee Wong\n  B@Example.com ;A@EXAMPLE.COM\n\n c@example.com,Cy');
    expect(out).toEqual({
      ok: true,
      testers: [
        { email: 'a@example.com', firstName: 'Ann', lastName: 'Lee Wong' },
        { email: 'B@Example.com' },
        { email: 'c@example.com', firstName: 'Cy' },
      ],
    });
  });
  it('refuses an empty list, a bad email, an over-long name and more than 50 testers', () => {
    expect(parseTesterLines('  \n ;')).toMatchObject({ ok: false });
    expect(parseTesterLines('nope')).toMatchObject({ ok: false, message: expect.stringContaining('nope') });
    expect(parseTesterLines(`a@example.com, ${'x'.repeat(101)}`)).toMatchObject({ ok: false });
    const many = Array.from({ length: MAX_TESTERS_PER_ADD + 1 }, (_, i) => `u${i}@example.com`).join('\n');
    expect(parseTesterLines(many)).toMatchObject({ ok: false });
    expect(parseTesterLines(many.split('\n').slice(0, MAX_TESTERS_PER_ADD).join('\n'))).toMatchObject({ ok: true });
  });
});

describe('sendBuildToGroupAction', () => {
  it('validates, sends and reports the review', async () => {
    expect(await sendBuildToGroupAction(idleResult, form({ storeAppId: apple.id }))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    const res = await sendBuildToGroupAction(idleResult, form({ storeAppId: apple.id, groupId: PUBLIC, buildId: 'b-t-420' }));
    expect(res).toMatchObject({ ok: true, message: expect.stringContaining('Beta App Review') });
    expect(world().builds.find((b) => b.id === 'b-t-420')?.externalState).toBe('WAITING_FOR_BETA_REVIEW');
  });
  it('shows a refusal verbatim', async () => {
    const res = await sendBuildToGroupAction(idleResult, form({ storeAppId: apple.id, groupId: PUBLIC, buildId: 'b-t-415' }));
    expect(res).toMatchObject({ ok: false, error: { kind: 'guard', message: 'Already in this group' } });
  });
});

describe('declareEncryptionAction', () => {
  it('checks the C2 build number on the server before declaring encryption', async () => {
    const b = world().builds.find((x) => x.id === 'b-t-420');
    if (!b) throw new Error('fixture build missing');
    b.internalState = 'MISSING_EXPORT_COMPLIANCE';
    b.usesNonExemptEncryption = null;
    const base = { storeAppId: apple.id, buildId: 'b-t-420', uses: 'false' };
    expect(await declareEncryptionAction(idleResult, form(base))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(await declareEncryptionAction(idleResult, form({ ...base, confirm: '421' }))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(audits()).toHaveLength(0);
    expect(await declareEncryptionAction(idleResult, form({ ...base, confirm: '420' }))).toMatchObject({ ok: true });
    expect(audits()[0]).toMatchObject({ action: 'apple.tf.encryption_declare', outcome: 'ok' });
  });
  it('rejects a bad `uses` value', async () => {
    expect(await declareEncryptionAction(idleResult, form({ storeAppId: apple.id, buildId: 'b-t-420', uses: 'maybe' }))).toMatchObject({
      ok: false,
      error: { kind: 'validation' },
    });
  });
});

describe('addTestersAction', () => {
  it('validates the email list before any store call', async () => {
    const bad = await addTestersAction(idleResult, form({ storeAppId: apple.id, groupId: QA, testers: 'nope' }));
    expect(bad).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(await addTestersAction(idleResult, form({ storeAppId: apple.id, groupId: QA, testers: '' }))).toMatchObject({ ok: false });
    expect(audits()).toHaveLength(0);
  });

  it('still reads the old single-tester fields and shows the inline "not an App Store Connect user" refusal', async () => {
    const badEmail = await addTestersAction(idleResult, form({ storeAppId: apple.id, groupId: QA, email: 'nope' }));
    expect(badEmail).toMatchObject({ ok: false, error: { kind: 'validation' } });
    const refused = await addTestersAction(idleResult, form({ storeAppId: apple.id, groupId: QA, email: 'stranger@example.com' }));
    expect(refused).toMatchObject({ ok: false, error: { kind: 'guard', message: expect.stringContaining('Not an App Store Connect user') } });
  });

  it('returns one result item per email, ok and refused mixed', async () => {
    const res = await addTestersAction(
      idleResult,
      form({ storeAppId: apple.id, groupId: QA, testers: 'dave@acme.example, Dave\nstranger@example.com' }),
    );
    expect(res).toMatchObject({ ok: true, message: '1 of 2 testers added' });
    expect(res.ok && res.items).toEqual([
      { label: 'dave@acme.example', status: 'ok' },
      { label: 'stranger@example.com', status: 'refused', message: expect.stringContaining('Not an App Store Connect user') },
    ]);
    expect(audits()).toHaveLength(2);
  });

  it('adds several testers to an external group', async () => {
    const res = await addTestersAction(idleResult, form({ storeAppId: apple.id, groupId: PUBLIC, testers: 'x@example.com;y@example.com' }));
    expect(res).toMatchObject({ ok: true, message: '2 testers added to the group' });
  });
});

describe('removeTesterAction and removeBuildFromGroupAction', () => {
  it('removes a tester by id (a public-link tester has no email)', async () => {
    expect(await removeTesterAction(idleResult, form({ storeAppId: apple.id, groupId: PUBLIC }))).toMatchObject({ ok: false });
    const res = await removeTesterAction(idleResult, form({ storeAppId: apple.id, groupId: PUBLIC, testerId: 'bt-1' }));
    expect(res).toMatchObject({ ok: true });
    expect(world().testers[PUBLIC]?.some((t) => t.id === 'bt-1')).toBe(false);
  });
  it('removes a build from a group', async () => {
    const res = await removeBuildFromGroupAction(idleResult, form({ storeAppId: apple.id, groupId: QA, buildId: 'b-t-415' }));
    expect(res).toMatchObject({ ok: true });
  });
});

describe('submitBetaReviewAction', () => {
  it('validates and shows the guard refusal for a build that is in no external group', async () => {
    expect(await submitBetaReviewAction(idleResult, form({ storeAppId: apple.id }))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    expect(await submitBetaReviewAction(idleResult, form({ storeAppId: apple.id, buildId: 'b-t-420' }))).toMatchObject({
      ok: false,
      error: { kind: 'guard' },
    });
  });
});

describe('setPublicLinkAction', () => {
  const group = () => world().groups.find((g) => g.id === PUBLIC);
  const base = () => ({ storeAppId: apple.id, groupId: PUBLIC });

  it('validates the operation and the limit range (1..10000, whole numbers)', async () => {
    expect(await setPublicLinkAction(idleResult, form({ ...base(), op: 'nope' }))).toMatchObject({ ok: false, error: { kind: 'validation' } });
    for (const limit of ['0', '10001', '1.5', 'abc', '']) {
      expect(await setPublicLinkAction(idleResult, form({ ...base(), op: 'limit', limit }))).toMatchObject({
        ok: false,
        error: { kind: 'validation' },
      });
    }
    expect(audits()).toHaveLength(0);
  });

  it('sets the limit at both ends of the range, clears it, disables and enables the link', async () => {
    expect(await setPublicLinkAction(idleResult, form({ ...base(), op: 'limit', limit: '1' }))).toMatchObject({ ok: true });
    expect(group()?.publicLinkLimit).toBe(1);
    expect(await setPublicLinkAction(idleResult, form({ ...base(), op: 'limit', limit: '10000' }))).toMatchObject({ ok: true });
    expect(group()?.publicLinkLimit).toBe(10000);
    expect(await setPublicLinkAction(idleResult, form({ ...base(), op: 'nolimit' }))).toMatchObject({ ok: true });
    expect(group()?.publicLinkLimitEnabled).toBe(false);
    expect(await setPublicLinkAction(idleResult, form({ ...base(), op: 'disable' }))).toMatchObject({ ok: true, message: 'Public link disabled' });
    expect(group()?.publicLinkEnabled).toBe(false);
    expect(await setPublicLinkAction(idleResult, form({ ...base(), op: 'enable' }))).toMatchObject({ ok: true });
    expect(group()?.publicLinkEnabled).toBe(true);
  });

  it('refuses an internal group', async () => {
    const res = await setPublicLinkAction(idleResult, form({ storeAppId: apple.id, groupId: QA, op: 'enable' }));
    expect(res).toMatchObject({ ok: false, error: { kind: 'guard', message: 'Internal groups have no public link' } });
  });
});
