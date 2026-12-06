import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { auditLog, products, storeAccounts, storeApps } from '@/db/schema';
import type { StoreAccountRow } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { accountSecretAad, encryptSecret } from '@/lib/crypto/secretbox';
import type { AppDb } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';
import { StoreError } from '@/lib/stores/errors';
import { mockCredentials } from '@/lib/stores/mock/credentials';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { createMockWorld, injectFault, mockWorld, setMockUserManagement } from '@/lib/stores/mock/world';
import { registry } from '@/lib/stores/registry';
import { insertAdmin, insertMember } from '@/test/actors';
import { createTestDb } from '@/test/db';
import {
  cancelAppleInvitation,
  getStoreUsers,
  inviteAppleUser,
  invitePlayUser,
  removeAppleUser,
  removePlayUser,
  setPlayGrant,
  updateAppleUser,
  updatePlayUser,
} from './store-users';

let database: AppDb;
let admin: Actor;
let member: Actor;
let apple: StoreAccountRow;
let google: StoreAccountRow;

function addAccount(store: 'apple' | 'google', developerId: string | null = null, label = `${store} acc`): StoreAccountRow {
  const creds = mockCredentials();
  const id = crypto.randomUUID();
  return database
    .insert(storeAccounts)
    .values({
      id,
      store,
      label,
      keyIdentity: store === 'apple' ? creds.apple.keyId : label === `${store} acc` ? creds.google.clientEmail : `${label}@x.example`,
      issuerId: store === 'apple' ? creds.apple.issuerId : null,
      developerId,
      secretEnc: encryptSecret(store === 'apple' ? JSON.stringify({ p8: creds.apple.p8 }) : creds.google.serviceAccountJson, accountSecretAad(id)),
      secretUpdatedAt: new Date(),
    })
    .returning()
    .get();
}

const audit = () => database.select().from(auditLog).all();
const health = (id: string) => database.select().from(storeAccounts).where(eq(storeAccounts.id, id)).get()?.health;
const team = () => mockWorld().appleTeam;
const dev = () => mockWorld().playDeveloper;
const developerUser = (email: string) => dev().users.find((u) => u.email === email);

beforeEach(() => {
  database = createTestDb();
  createMockWorld();
  admin = insertAdmin(database);
  member = insertMember(database);
  apple = addAccount('apple');
  google = addAccount('google', FIXTURE_IDS.googleDeveloperId);
});

describe('getStoreUsers', () => {
  it('reads the Apple team on demand and records usersAccess ok', async () => {
    const view = await getStoreUsers(apple.id);
    expect(view).toMatchObject({ store: 'apple', state: 'ready' });
    if (view.store !== 'apple' || view.state !== 'ready') throw new Error('unreachable');
    expect(view.users.map((u) => u.username)).toContain('owner@acme.example');
    expect(view.invitations.map((i) => i.email)).toEqual(['erin@acme.example']);
    expect(view.apps.length).toBeGreaterThan(0);
    expect(health(apple.id)?.usersAccess?.status).toBe('ok');
  });

  it('a weak key is the setup view (not an error) and records forbidden', async () => {
    setMockUserManagement(mockWorld(), 'apple', false);
    const view = await getStoreUsers(apple.id);
    expect(view).toMatchObject({ store: 'apple', state: 'setup', reason: 'forbidden' });
    expect(view.state === 'setup' && view.hint.title).toContain('team key');
    expect(health(apple.id)?.usersAccess?.status).toBe('forbidden');
    expect(health(apple.id)?.lastError).toBeUndefined();
  });

  it('Google: missing Developer ID is the setup view; with one the users and linked packages are returned', async () => {
    const noId = addAccount('google', null, 'g2');
    expect(await getStoreUsers(noId.id)).toMatchObject({ state: 'setup', reason: 'no_developer_id' });
    const product = database.insert(products).values({ name: 'Tickets' }).returning().get();
    database.insert(storeApps).values({ productId: product.id, storeAccountId: google.id, store: 'google', storeRef: FIXTURE_IDS.google.tickets, name: 'Tickets' }).run();
    const view = await getStoreUsers(google.id);
    expect(view).toMatchObject({ store: 'google', state: 'ready', developerId: FIXTURE_IDS.googleDeveloperId });
    if (view.store !== 'google' || view.state !== 'ready') throw new Error('unreachable');
    expect(view.packages).toEqual([{ packageName: FIXTURE_IDS.google.tickets, name: 'Tickets' }]);
    expect(view.users.map((u) => u.email)).toContain('tess@acme.example');
  });

  it('Google: a weak service account is the setup view', async () => {
    setMockUserManagement(mockWorld(), 'google', false);
    expect(await getStoreUsers(google.id)).toMatchObject({ state: 'setup', reason: 'forbidden' });
    expect(health(google.id)?.usersAccess?.status).toBe('forbidden');
  });

  it('other store errors are thrown', async () => {
    injectFault(mockWorld(), { store: 'apple', op: 'listTeamUsers', kind: 'transient' } as never);
    await expect(getStoreUsers(apple.id)).rejects.toBeInstanceOf(StoreError);
  });
});

describe('Apple mutations', () => {
  const invite = {
    email: 'new@acme.example',
    firstName: 'New',
    lastName: 'Person',
    roles: ['DEVELOPER' as const],
    allAppsVisible: true,
    provisioningAllowed: false,
    visibleAppIds: [],
  };

  it('invites: audit target holds the email, params do not', async () => {
    await inviteAppleUser(admin, apple.id, invite);
    expect(team().invitations.some((i) => i.email === 'new@acme.example')).toBe(true);
    const row = audit()[0];
    expect(row).toMatchObject({ action: 'apple.user.invite', outcome: 'ok', storeAccountId: apple.id, storeAppId: null });
    expect(row?.target).toBe('apple acc · invite new@acme.example');
    expect(JSON.stringify(row?.params)).not.toContain('new@acme.example');
  });

  it('refuses a member actor and a bad role set, audited as guard, nothing written', async () => {
    await expect(inviteAppleUser(member, apple.id, invite)).rejects.toThrow('Administrators only');
    await expect(inviteAppleUser(admin, apple.id, { ...invite, roles: ['ACCOUNT_HOLDER'] })).rejects.toBeInstanceOf(GuardError);
    await expect(
      inviteAppleUser(admin, apple.id, { ...invite, roles: ['ADMIN'], allAppsVisible: false, visibleAppIds: ['x'] }),
    ).rejects.toBeInstanceOf(GuardError);
    await expect(inviteAppleUser(admin, apple.id, { ...invite, email: 'ALICE@acme.example' })).rejects.toThrow('already a user');
    await expect(inviteAppleUser(admin, apple.id, { ...invite, email: 'erin@acme.example' })).rejects.toThrow('already invited');
    expect(audit().every((r) => r.outcome === 'error' && r.errorKind === 'guard')).toBe(true);
    expect(team().invitations).toHaveLength(1);
  });

  it('a weak key on write is a permission row and usersAccess forbidden', async () => {
    setMockUserManagement(mockWorld(), 'apple', false);
    await expect(inviteAppleUser(admin, apple.id, invite)).rejects.toMatchObject({ name: 'StoreError' });
    expect(audit()[0]).toMatchObject({ outcome: 'error', errorKind: 'permission' });
    expect(health(apple.id)?.usersAccess?.status).toBe('forbidden');
  });

  it('updates roles with rolesFrom/rolesTo and sends no app list for a role-only change', async () => {
    const spy = vi.spyOn(registry.apple(apple), 'updateTeamUser');
    await updateAppleUser(admin, apple.id, 'ascu-bob', { roles: ['APP_MANAGER'], allAppsVisible: false, provisioningAllowed: false });
    expect(spy.mock.calls[0]?.[1].visibleAppIds).toBeUndefined();
    expect(team().users.find((u) => u.id === 'ascu-bob')?.roles).toEqual(['APP_MANAGER']);
    const row = audit()[0];
    expect(row).toMatchObject({ action: 'apple.user.update', target: 'apple acc · bob@acme.example' });
    expect(row?.params).toMatchObject({ userId: 'ascu-bob', rolesFrom: ['DEVELOPER'], rolesTo: ['APP_MANAGER'] });
    expect(row?.params).not.toHaveProperty('visibleAppIds');
  });

  it('refuses the Account Holder and a missing user', async () => {
    await expect(updateAppleUser(admin, apple.id, 'ascu-owner', { roles: ['ADMIN'], allAppsVisible: true, provisioningAllowed: false })).rejects.toThrow('Account Holder');
    await expect(removeAppleUser(admin, apple.id, 'ascu-owner', 'owner@acme.example')).rejects.toThrow('Account Holder');
    await expect(removeAppleUser(admin, apple.id, 'nope', 'x')).rejects.toThrow('reload');
  });

  it('a truncated user keeps the apps past 50 (complete list − unticked + ticked)', async () => {
    const bob = team().users.find((u) => u.id === 'ascu-bob');
    if (!bob) throw new Error('seed');
    bob.visibleApps = Array.from({ length: 60 }, (_, i) => ({ id: `app-${i}`, name: `App ${i}` }));
    const spy = vi.spyOn(registry.apple(apple), 'updateTeamUser').mockResolvedValue(bob);
    const ticked = bob.visibleApps.slice(0, 50).map((a) => a.id).filter((id) => id !== 'app-3');
    await updateAppleUser(admin, apple.id, 'ascu-bob', { roles: ['DEVELOPER'], allAppsVisible: false, provisioningAllowed: false, visibleAppIds: [...ticked, 'extra'] });
    const sent = spy.mock.calls[0]?.[1].visibleAppIds ?? [];
    expect(sent).toContain('app-55');
    expect(sent).toContain('extra');
    expect(sent).not.toContain('app-3');
    expect(sent).toHaveLength(60);
  });

  it('refuses the edit when the complete list of a truncated user cannot be loaded', async () => {
    const bob = team().users.find((u) => u.id === 'ascu-bob');
    if (!bob) throw new Error('seed');
    bob.visibleApps = Array.from({ length: 60 }, (_, i) => ({ id: `app-${i}`, name: `App ${i}` }));
    vi.spyOn(registry.apple(apple), 'listUserVisibleApps').mockRejectedValue(new Error('boom'));
    const update = vi.spyOn(registry.apple(apple), 'updateTeamUser');
    await expect(
      updateAppleUser(admin, apple.id, 'ascu-bob', { roles: ['DEVELOPER'], allAppsVisible: false, provisioningAllowed: false, visibleAppIds: ['app-1'] }),
    ).rejects.toThrow('Edit app access in App Store Connect');
    expect(update).not.toHaveBeenCalled();
    expect(audit()[0]).toMatchObject({ errorKind: 'guard' });
  });

  it('removes only with the typed email (C2) and audits roles', async () => {
    await expect(removeAppleUser(admin, apple.id, 'ascu-bob', 'wrong@x.example')).rejects.toThrow('Type the email');
    expect(team().users.some((u) => u.id === 'ascu-bob')).toBe(true);
    await removeAppleUser(admin, apple.id, 'ascu-bob', 'BOB@acme.example');
    expect(team().users.some((u) => u.id === 'ascu-bob')).toBe(false);
    expect(audit().at(-1)).toMatchObject({ action: 'apple.user.remove', outcome: 'ok', target: 'apple acc · remove bob@acme.example' });
    expect(audit().at(-1)?.params).toEqual({ userId: 'ascu-bob', roles: ['DEVELOPER'] });
  });

  it('cancels an invitation; a vanished one is refused', async () => {
    await cancelAppleInvitation(admin, apple.id, 'ascinv-erin');
    expect(team().invitations).toHaveLength(0);
    expect(audit()[0]).toMatchObject({ action: 'apple.user.invitation_cancel', target: 'apple acc · cancel invitation erin@acme.example' });
    await expect(cancelAppleInvitation(admin, apple.id, 'ascinv-erin')).rejects.toThrow('reload');
  });
});

describe('Google mutations', () => {
  it('invites with grants as one multi-step audit row with progress', async () => {
    await invitePlayUser(admin, google.id, {
      email: 'new@acme.example',
      permissions: ['CAN_VIEW_APP_QUALITY_GLOBAL'],
      grants: [{ packageName: FIXTURE_IDS.google.tickets, appLevelPermissions: ['CAN_MANAGE_TRACK_APKS'] }],
    });
    const user = developerUser('new@acme.example');
    expect(user?.accessState).toBe('INVITED');
    expect(user?.grants).toHaveLength(1);
    expect(audit()).toHaveLength(1);
    expect(audit()[0]).toMatchObject({ action: 'google.user.invite', outcome: 'ok', target: 'google acc · invite new@acme.example' });
    expect(audit()[0]?.progress).toMatchObject({ planned: 2, done: 2 });
    expect(audit()[0]?.params).toMatchObject({ developerId: FIXTURE_IDS.googleDeveloperId, grantPackages: [FIXTURE_IDS.google.tickets], steps: 2 });
  });

  it('records the failed step when a grant fails after the user was created', async () => {
    vi.spyOn(registry.google(google), 'createGrant').mockRejectedValue(new StoreError({ kind: 'transient', store: 'google', op: 'createGrant', message: 'x' }));
    await expect(
      invitePlayUser(admin, google.id, { email: 'n@acme.example', permissions: [], grants: [{ packageName: FIXTURE_IDS.google.tickets, appLevelPermissions: ['CAN_MANAGE_TRACK_APKS'] }] }),
    ).rejects.toBeInstanceOf(StoreError);
    expect(developerUser('n@acme.example')).toBeDefined();
    expect(audit()[0]).toMatchObject({ outcome: 'error' });
    expect(audit()[0]?.progress).toMatchObject({ planned: 2, done: 1 });
    expect(audit()[0]?.progress).toHaveProperty('failedStep');
  });

  it('refuses deprecated or unknown new permissions and a missing Developer ID', async () => {
    await expect(invitePlayUser(admin, google.id, { email: 'a@x.example', permissions: ['CAN_SEE_ALL_APPS'], grants: [] })).rejects.toThrow('deprecated');
    await expect(invitePlayUser(admin, google.id, { email: 'a@x.example', permissions: ['NOPE'], grants: [] })).rejects.toThrow('Unknown');
    const noId = addAccount('google', null, 'g3');
    await expect(invitePlayUser(admin, noId.id, { email: 'a@x.example', permissions: [], grants: [] })).rejects.toThrow('Developer ID');
  });

  it('audits a missing Developer ID, a wrong store and a missing account as refusals, after the admin check', async () => {
    const noId = addAccount('google', null, 'g4');
    const calls: [string, (actor: Actor, accountId: string) => Promise<void>][] = [
      ['google.user.invite', (a, id) => invitePlayUser(a, id, { email: 'a@x.example', permissions: [], grants: [] })],
      ['google.user.update', (a, id) => updatePlayUser(a, id, 'tess@acme.example', [])],
      ['google.user.remove', (a, id) => removePlayUser(a, id, 'tess@acme.example', 'tess@acme.example')],
      ['google.grant.set', (a, id) => setPlayGrant(a, id, 'tess@acme.example', { packageName: FIXTURE_IDS.google.tickets, appLevelPermissions: null })],
    ];
    for (const [action, call] of calls) {
      const before = audit().length;
      await expect(call(admin, noId.id)).rejects.toThrow('Enter the Developer ID on the account page first');
      await expect(call(member, noId.id)).rejects.toThrow('Administrators only');
      await expect(call(admin, apple.id)).rejects.toThrow('This is not a google account');
      await expect(call(admin, 'missing')).rejects.toThrow('Store account not found');
      const added = audit().filter((r) => r.action === action);
      expect(audit().length - before).toBe(4);
      expect(added).toHaveLength(4);
      expect(added.every((r) => r.outcome === 'error' && r.errorKind === 'guard')).toBe(true);
      expect(added.map((r) => r.errorMessage)).toContain('Enter the Developer ID on the account page first');
    }
  });

  it('updates permissions with from/to and preserves values already held', async () => {
    await updatePlayUser(admin, google.id, 'tess@acme.example', ['CAN_VIEW_APP_QUALITY_GLOBAL', 'CAN_REPLY_TO_REVIEWS_GLOBAL']);
    expect(developerUser('tess@acme.example')?.developerAccountPermissions).toEqual(['CAN_VIEW_APP_QUALITY_GLOBAL', 'CAN_REPLY_TO_REVIEWS_GLOBAL']);
    expect(audit()[0]?.params).toMatchObject({ permissionsFrom: ['CAN_VIEW_APP_QUALITY_GLOBAL'], permissionsTo: ['CAN_VIEW_APP_QUALITY_GLOBAL', 'CAN_REPLY_TO_REVIEWS_GLOBAL'] });
  });

  it('self-lockout: the service account cannot be removed, demoted, or have its grants touched; the owner is partial', async () => {
    const self = google.keyIdentity;
    await expect(removePlayUser(admin, google.id, self, self)).rejects.toThrow('lock the tool out');
    await expect(updatePlayUser(admin, google.id, self, ['CAN_REPLY_TO_REVIEWS_GLOBAL'])).rejects.toThrow('lock the tool out');
    await expect(setPlayGrant(admin, google.id, self, { packageName: FIXTURE_IDS.google.tickets, appLevelPermissions: ['CAN_MANAGE_TRACK_APKS'] })).rejects.toThrow('lock the tool out');
    await expect(setPlayGrant(admin, google.id, self, { packageName: FIXTURE_IDS.google.tickets, appLevelPermissions: null })).rejects.toThrow('lock the tool out');
    await expect(removePlayUser(admin, google.id, 'owner@acme.example', 'owner@acme.example')).rejects.toThrow('cannot be managed');
    expect(developerUser(self)).toBeDefined();
    expect(audit().every((r) => r.errorKind === 'guard')).toBe(true);
  });

  it('removes with the typed email only', async () => {
    await expect(removePlayUser(admin, google.id, 'ivan@acme.example', 'nope')).rejects.toThrow('Type the email');
    await removePlayUser(admin, google.id, 'ivan@acme.example', 'IVAN@acme.example');
    expect(developerUser('ivan@acme.example')).toBeUndefined();
    expect(audit().at(-1)).toMatchObject({ action: 'google.user.remove', target: 'google acc · remove ivan@acme.example' });
  });

  it('setPlayGrant picks create, update and delete from the fresh list', async () => {
    const pkg = FIXTURE_IDS.google.tickets;
    await setPlayGrant(admin, google.id, 'ivan@acme.example', { packageName: pkg, appLevelPermissions: ['CAN_MANAGE_TRACK_APKS'] });
    expect(developerUser('ivan@acme.example')?.grants).toHaveLength(1);
    await setPlayGrant(admin, google.id, 'ivan@acme.example', { packageName: pkg, appLevelPermissions: ['CAN_MANAGE_TRACK_USERS'] });
    expect(developerUser('ivan@acme.example')?.grants[0]?.appLevelPermissions).toEqual(['CAN_MANAGE_TRACK_USERS']);
    await setPlayGrant(admin, google.id, 'ivan@acme.example', { packageName: pkg, appLevelPermissions: null });
    expect(developerUser('ivan@acme.example')?.grants).toHaveLength(0);
    expect(audit().map((r) => (r.params as { op: string }).op)).toEqual(['create', 'update', 'delete']);
    expect(audit()[0]?.target).toBe(`google acc · ivan@acme.example · ${pkg}`);
    await expect(setPlayGrant(admin, google.id, 'ivan@acme.example', { packageName: pkg, appLevelPermissions: null })).rejects.toThrow('no grant');
  });
});
