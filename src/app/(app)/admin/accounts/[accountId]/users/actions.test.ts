import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, storeAccounts } from '@/db/schema';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import { createSession, sessionCookieName } from '@/lib/auth/session';
import type { AppDb } from '@/lib/db';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { createMockWorld, mockWorld, setMockUserManagement } from '@/lib/stores/mock/world';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';

let jar: Record<string, string> = {};
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (n: string) => (n in jar ? { name: n, value: jar[n] } : undefined), set: vi.fn() }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import AccountUsersPage from './page';
import {
  cancelAppleInvitationAction,
  inviteAppleUserAction,
  invitePlayUserAction,
  removeAppleUserAction,
  removePlayUserAction,
  setPlayGrantAction,
  updateAppleUserAction,
  updatePlayUserAction,
} from './actions';

const idle = { ok: true as const, message: '' };
function form(o: Record<string, string | string[]>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) for (const x of Array.isArray(v) ? v : [v]) f.append(k, x);
  return f;
}
async function digestOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as { digest?: string }).digest ?? String(e);
  }
  return '';
}

let database: AppDb;
let appleId: string;
let googleId: string;
const audits = () => database.select().from(auditLog).all();

function addAccount(store: 'apple' | 'google'): string {
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  database
    .insert(storeAccounts)
    .values({
      id,
      store,
      label: `${store} acc`,
      keyIdentity: store === 'apple' ? creds.apple.keyId : creds.google.clientEmail,
      issuerId: store === 'apple' ? creds.apple.issuerId : null,
      developerId: store === 'google' ? FIXTURE_IDS.googleDeveloperId : null,
      secretEnc: encryptSecret(store === 'apple' ? JSON.stringify({ p8: creds.apple.p8 }) : creds.google.serviceAccountJson, accountSecretAad(id)),
      secretUpdatedAt: new Date(),
    })
    .run();
  return id;
}

beforeEach(() => {
  jar = {};
  database = createTestDb();
  createMockWorld();
  appleId = addAccount('apple');
  googleId = addAccount('google');
});

const signInAdmin = () => {
  jar[sessionCookieName()] = createSession(insertAdmin(database).id).token;
};

describe('every action is admin-only', () => {
  const calls: [string, (f: FormData) => Promise<unknown>][] = [
    ['inviteAppleUser', (f) => inviteAppleUserAction(idle, f)],
    ['updateAppleUser', (f) => updateAppleUserAction(idle, f)],
    ['removeAppleUser', (f) => removeAppleUserAction(idle, f)],
    ['cancelAppleInvitation', (f) => cancelAppleInvitationAction(idle, f)],
    ['invitePlayUser', (f) => invitePlayUserAction(idle, f)],
    ['updatePlayUser', (f) => updatePlayUserAction(idle, f)],
    ['removePlayUser', (f) => removePlayUserAction(idle, f)],
    ['setPlayGrant', (f) => setPlayGrantAction(idle, f)],
  ];
  it.each(calls)('%s redirects an anonymous visitor and a member, writing nothing', async (_name, call) => {
    const body = form({ accountId: appleId, userId: 'ascu-bob', email: 'a@b.example' });
    expect(await digestOf(call(body))).toContain('/login');
    jar[sessionCookieName()] = createSession(insertMember(database).id).token;
    expect(await digestOf(call(body))).toContain('/?denied=admin');
    expect(audits()).toHaveLength(0);
  });
});

describe('Apple actions', () => {
  it('invites and audits; validates the form', async () => {
    signInAdmin();
    const bad = await inviteAppleUserAction(idle, form({ accountId: appleId, email: 'nope', firstName: 'A', lastName: 'B', roles: ['DEVELOPER'], allAppsVisible: 'on' }));
    expect(bad).toMatchObject({ ok: false, error: { kind: 'validation' } });
    const unknownRole = await inviteAppleUserAction(idle, form({ accountId: appleId, email: 'a@b.example', firstName: 'A', lastName: 'B', roles: ['KING'], allAppsVisible: 'on' }));
    expect(unknownRole).toMatchObject({ ok: false, error: { kind: 'validation' } });
    const ok = await inviteAppleUserAction(idle, form({ accountId: appleId, email: 'a@b.example', firstName: 'A', lastName: 'B', roles: ['DEVELOPER'], allAppsVisible: 'on' }));
    expect(ok).toMatchObject({ ok: true });
    expect(audits()[0]).toMatchObject({ action: 'apple.user.invite', outcome: 'ok' });
  });

  it('a role-only change posts no app list; a changed list is sent', async () => {
    signInAdmin();
    const base = { accountId: appleId, userId: 'ascu-bob', roles: ['DEVELOPER'], appsChanged: '0', visibleAppIds: [FIXTURE_IDS.apple.tickets] };
    expect(await updateAppleUserAction(idle, form(base))).toMatchObject({ ok: true });
    expect(audits()[0]?.params).not.toHaveProperty('visibleAppIds');
    expect(await updateAppleUserAction(idle, form({ ...base, appsChanged: '1', visibleAppIds: [FIXTURE_IDS.apple.tickets, FIXTURE_IDS.apple.kiosk] }))).toMatchObject({ ok: true });
    expect(audits()[1]?.params).toMatchObject({ visibleAppIds: [FIXTURE_IDS.apple.tickets, FIXTURE_IDS.apple.kiosk] });
    expect(mockWorld().appleTeam.users.find((u) => u.id === 'ascu-bob')?.visibleApps).toHaveLength(2);
  });

  it('refuses a guard violation as a guard result', async () => {
    signInAdmin();
    const res = await removeAppleUserAction(idle, form({ accountId: appleId, userId: 'ascu-owner', confirm: 'owner@acme.example' }));
    expect(res).toMatchObject({ ok: false, error: { kind: 'guard', message: 'The Account Holder is managed by Apple' } });
  });

  it('removes with the typed email and cancels an invitation', async () => {
    signInAdmin();
    expect(await removeAppleUserAction(idle, form({ accountId: appleId, userId: 'ascu-bob', confirm: 'bob@acme.example' }))).toMatchObject({ ok: true });
    expect(await cancelAppleInvitationAction(idle, form({ accountId: appleId, invitationId: 'ascinv-erin' }))).toMatchObject({ ok: true });
  });

  it('a permission error on a write carries the setup hint', async () => {
    signInAdmin();
    setMockUserManagement(mockWorld(), 'apple', false);
    const res = await cancelAppleInvitationAction(idle, form({ accountId: appleId, invitationId: 'ascinv-erin' }));
    expect(res).toMatchObject({ ok: false, error: { kind: 'permission', message: expect.stringContaining('team key') } });
    expect(!res.ok && res.error.details?.length).toBeGreaterThan(0);
    expect(audits()[0]).toMatchObject({ outcome: 'error', errorKind: 'permission' });
  });
});

describe('Google actions', () => {
  it('invites with grants from the grant:<package> fields (empty ones dropped)', async () => {
    signInAdmin();
    const pkg = FIXTURE_IDS.google.tickets;
    const res = await invitePlayUserAction(
      idle,
      form({ accountId: googleId, email: 'new@acme.example', permissions: ['CAN_VIEW_APP_QUALITY_GLOBAL'], grantPackage: [pkg, 'com.other'], [`grant:${pkg}`]: ['CAN_MANAGE_TRACK_APKS'] }),
    );
    expect(res).toMatchObject({ ok: true });
    expect(mockWorld().playDeveloper.users.find((u) => u.email === 'new@acme.example')?.grants).toHaveLength(1);
  });

  it('updates, sets and removes a grant, removes a user', async () => {
    signInAdmin();
    const pkg = FIXTURE_IDS.google.tickets;
    expect(await updatePlayUserAction(idle, form({ accountId: googleId, email: 'tess@acme.example', permissions: ['CAN_REPLY_TO_REVIEWS_GLOBAL'] }))).toMatchObject({ ok: true });
    expect(await setPlayGrantAction(idle, form({ accountId: googleId, email: 'ivan@acme.example', packageName: pkg, permissions: ['CAN_MANAGE_TRACK_APKS'] }))).toMatchObject({ ok: true });
    expect(await setPlayGrantAction(idle, form({ accountId: googleId, email: 'ivan@acme.example', packageName: pkg, remove: '1' }))).toMatchObject({ ok: true });
    expect(await removePlayUserAction(idle, form({ accountId: googleId, email: 'ivan@acme.example', confirm: 'wrong' }))).toMatchObject({ ok: false, error: { kind: 'guard' } });
    expect(await removePlayUserAction(idle, form({ accountId: googleId, email: 'ivan@acme.example', confirm: 'ivan@acme.example' }))).toMatchObject({ ok: true });
  });

  it('the tool cannot lock itself out through any action', async () => {
    signInAdmin();
    const self = mockCredentials().google.clientEmail;
    const pkg = FIXTURE_IDS.google.tickets;
    for (const res of [
      await removePlayUserAction(idle, form({ accountId: googleId, email: self, confirm: self })),
      await updatePlayUserAction(idle, form({ accountId: googleId, email: self, permissions: ['CAN_REPLY_TO_REVIEWS_GLOBAL'] })),
      await setPlayGrantAction(idle, form({ accountId: googleId, email: self, packageName: pkg, permissions: ['CAN_MANAGE_TRACK_APKS'] })),
      await setPlayGrantAction(idle, form({ accountId: googleId, email: self, packageName: pkg, remove: '1' })),
    ]) {
      expect(res).toMatchObject({ ok: false, error: { kind: 'guard', message: 'This would lock the tool out' } });
    }
  });

  it('a weak service account on write returns the Google setup hint', async () => {
    signInAdmin();
    setMockUserManagement(mockWorld(), 'google', false);
    const res = await updatePlayUserAction(idle, form({ accountId: googleId, email: 'tess@acme.example', permissions: ['CAN_REPLY_TO_REVIEWS_GLOBAL'] }));
    expect(res).toMatchObject({ ok: false, error: { kind: 'permission', message: 'The service account cannot manage users' } });
  });
});

describe('users page', () => {
  const render = (id: string) => AccountUsersPage({ params: Promise.resolve({ accountId: id }) });

  it('requires an admin', async () => {
    expect(await digestOf(render(appleId))).toContain('/login');
    jar[sessionCookieName()] = createSession(insertMember(database).id).token;
    expect(await digestOf(render(appleId))).toContain('/?denied=admin');
  });

  it('renders for an admin, 404s for an unknown account, shows the setup hint for a weak key', async () => {
    signInAdmin();
    expect(await render(appleId)).toBeTruthy();
    expect(await digestOf(render('nope'))).toContain('NEXT_HTTP_ERROR_FALLBACK;404');
    setMockUserManagement(mockWorld(), 'apple', false);
    expect(await render(appleId)).toBeTruthy();
    const health = database.select().from(storeAccounts).all().find((a) => a.id === appleId)?.health;
    expect(health?.usersAccess?.status).toBe('forbidden');
  });
});
