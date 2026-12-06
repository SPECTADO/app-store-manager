import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { storeAccounts } from '@/db/schema';
import type { Actor } from '@/lib/domain/types';
import { setDeveloperId } from '@/lib/services/accounts';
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
} from '@/lib/services/store-users';
import { FIXTURE_IDS } from '@/lib/stores/mock/fixture';
import { setMockUserManagement } from '@/lib/stores/mock/world';
import { insertAdmin, insertMember } from '@/test/actors';
import { type Accounts, type Flow, auditSince, connectAccounts, startFlow } from './support';

// Flow 12 (design v2-rework §7.3): store-account users of both stores, admin only, through the account path.
let flow: Flow;
let admin: Actor;
let member: Actor;
let accounts: Accounts;
let setupRows: number;

beforeEach(async () => {
  flow = startFlow();
  admin = insertAdmin(flow.database);
  member = insertMember(flow.database);
  accounts = await connectAccounts(admin);
  setupRows = auditSince(flow.database, 0).length;
});

const rows = () => auditSince(flow.database, setupRows);
const health = (accountId: string) => flow.database.select().from(storeAccounts).where(eq(storeAccounts.id, accountId)).get()?.health;
const team = () => flow.world.appleTeam;
const dev = () => flow.world.playDeveloper;
const invite = {
  email: 'new.dev@acme.example',
  firstName: 'New',
  lastName: 'Dev',
  roles: ['DEVELOPER' as const],
  allAppsVisible: true,
  provisioningAllowed: false,
  visibleAppIds: [],
};

describe('flow 12: store users', () => {
  it('Apple: list → invite → update roles → cancel → remove (typed email), one audit row per write', async () => {
    const view = await getStoreUsers(accounts.apple);
    expect(view).toMatchObject({ store: 'apple', state: 'ready' });
    expect(health(accounts.apple)?.usersAccess?.status).toBe('ok');
    expect(rows()).toEqual([]); // reads are not audited

    await inviteAppleUser(admin, accounts.apple, invite);
    expect(team().invitations.some((i) => i.email === invite.email)).toBe(true);

    await updateAppleUser(admin, accounts.apple, 'ascu-bob', { roles: ['APP_MANAGER'], allAppsVisible: true, provisioningAllowed: false });
    expect(team().users.find((u) => u.id === 'ascu-bob')?.roles).toEqual(['APP_MANAGER']);

    await cancelAppleInvitation(admin, accounts.apple, 'ascinv-erin');
    expect(team().invitations.some((i) => i.id === 'ascinv-erin')).toBe(false);

    await expect(removeAppleUser(admin, accounts.apple, 'ascu-bob', 'not the email')).rejects.toThrow('Type the email');
    await removeAppleUser(admin, accounts.apple, 'ascu-bob', 'bob@acme.example');
    expect(team().users.some((u) => u.id === 'ascu-bob')).toBe(false);

    const written = rows();
    expect(written.map((r) => [r.action, r.outcome, r.errorKind])).toEqual([
      ['apple.user.invite', 'ok', null],
      ['apple.user.update', 'ok', null],
      ['apple.user.invitation_cancel', 'ok', null],
      ['apple.user.remove', 'error', 'guard'],
      ['apple.user.remove', 'ok', null],
    ]);
    expect(written.every((r) => r.storeAccountId === accounts.apple && r.storeAppId === null && r.userId === admin.id)).toBe(true);
    // personal data lives in the target only, never in the params
    expect(written[0]?.target).toContain(invite.email);
    expect(JSON.stringify(written.map((r) => r.params))).not.toMatch(/@/);
  });

  it('Apple: a weak key shows the setup view (no error row on read) and a permission row on a write', async () => {
    setMockUserManagement(flow.world, 'apple', false);
    const view = await getStoreUsers(accounts.apple);
    expect(view).toMatchObject({ store: 'apple', state: 'setup', reason: 'forbidden' });
    expect(view.state === 'setup' && view.hint.title).toBe('Store-account users need a team key with the Admin role');
    expect(rows()).toEqual([]);
    expect(health(accounts.apple)?.usersAccess?.status).toBe('forbidden');
    expect(health(accounts.apple)?.lastError).toBeUndefined();

    await expect(inviteAppleUser(admin, accounts.apple, invite)).rejects.toMatchObject({ kind: 'permission' });
    expect(rows()).toMatchObject([{ action: 'apple.user.invite', outcome: 'error', errorKind: 'permission' }]);

    // a key that is fixed later clears the state on the next successful use
    setMockUserManagement(flow.world, 'apple', true);
    expect(await getStoreUsers(accounts.apple)).toMatchObject({ state: 'ready' });
    expect(health(accounts.apple)?.usersAccess?.status).toBe('ok');
  });

  it('Apple: a member actor is refused before any store write', async () => {
    await expect(inviteAppleUser(member, accounts.apple, invite)).rejects.toThrow('Administrators only');
    expect(team().invitations.some((i) => i.email === invite.email)).toBe(false);
  });

  it('Google: no Developer ID → setup; set the id → list → invite with a grant → patch → delete', async () => {
    expect(await getStoreUsers(accounts.google)).toMatchObject({ store: 'google', state: 'setup', reason: 'no_developer_id' });
    expect(rows()).toEqual([]);

    await setDeveloperId(admin, accounts.google, FIXTURE_IDS.googleDeveloperId);
    const view = await getStoreUsers(accounts.google);
    expect(view).toMatchObject({ store: 'google', state: 'ready', developerId: FIXTURE_IDS.googleDeveloperId });
    expect(view.state === 'ready' && view.store === 'google' && view.users.map((u) => u.email)).toContain('tess@acme.example');

    const email = 'new.dev@acme.example';
    await invitePlayUser(admin, accounts.google, {
      email,
      permissions: ['CAN_VIEW_APP_QUALITY_GLOBAL'],
      grants: [{ packageName: FIXTURE_IDS.google.tickets, appLevelPermissions: ['CAN_MANAGE_TRACK_APKS'] }],
    });
    expect(dev().users.find((u) => u.email === email)).toMatchObject({ accessState: 'INVITED', grants: [{ packageName: FIXTURE_IDS.google.tickets }] });

    await updatePlayUser(admin, accounts.google, email, ['CAN_VIEW_APP_QUALITY_GLOBAL', 'CAN_REPLY_TO_REVIEWS_GLOBAL']);
    expect(dev().users.find((u) => u.email === email)?.developerAccountPermissions).toContain('CAN_REPLY_TO_REVIEWS_GLOBAL');
    await setPlayGrant(admin, accounts.google, email, { packageName: FIXTURE_IDS.google.tickets, appLevelPermissions: null });
    expect(dev().users.find((u) => u.email === email)?.grants).toHaveLength(0);

    await expect(removePlayUser(admin, accounts.google, email, 'nope')).rejects.toThrow('Type the email');
    await removePlayUser(admin, accounts.google, email, email);
    expect(dev().users.some((u) => u.email === email)).toBe(false);

    expect(rows().map((r) => [r.action, r.outcome])).toEqual([
      ['account.developer_id_set', 'ok'],
      ['google.user.invite', 'ok'],
      ['google.user.update', 'ok'],
      ['google.grant.set', 'ok'],
      ['google.user.remove', 'error'],
      ['google.user.remove', 'ok'],
    ]);
    expect(JSON.stringify(rows().map((r) => r.params))).not.toContain(email);
  });

  it('Google: the tool’s own service account cannot be removed or demoted (self-lockout)', async () => {
    await setDeveloperId(admin, accounts.google, FIXTURE_IDS.googleDeveloperId);
    const self = flow.database.select().from(storeAccounts).where(eq(storeAccounts.id, accounts.google)).get()?.keyIdentity ?? '';
    expect(self).not.toBe('');
    await expect(removePlayUser(admin, accounts.google, self, self)).rejects.toThrow('lock the tool out');
    await expect(updatePlayUser(admin, accounts.google, self, ['CAN_REPLY_TO_REVIEWS_GLOBAL'])).rejects.toThrow('lock the tool out');
    expect(dev().users.some((u) => u.email === self)).toBe(true);
    expect(rows().filter((r) => r.action.startsWith('google.user.')).every((r) => r.errorKind === 'guard')).toBe(true);
  });

  it('Google: a weak service account shows the setup view', async () => {
    await setDeveloperId(admin, accounts.google, FIXTURE_IDS.googleDeveloperId);
    setMockUserManagement(flow.world, 'google', false);
    expect(await getStoreUsers(accounts.google)).toMatchObject({ state: 'setup', reason: 'forbidden' });
    expect(health(accounts.google)?.usersAccess?.status).toBe('forbidden');
  });
});
