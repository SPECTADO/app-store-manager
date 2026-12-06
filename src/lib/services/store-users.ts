import { GuardError } from '@/lib/actions/result';
import {
  PLAY_APP_PERMISSIONS,
  PLAY_DEVELOPER_PERMISSIONS,
  STORE_USER_SETUP,
  appleRolesRefusal,
  appleUserRefusal,
  playUserRefusal,
} from '@/lib/domain/store-users';
import type { PlayPermissionEntry } from '@/lib/domain/store-users';
import type { Actor, Store } from '@/lib/domain/types';
import { patchAccountHealth } from '@/lib/sync/account-health';
import type {
  AppleAppSummary,
  AppleTeamInvitation,
  AppleTeamInviteInput,
  AppleTeamUser,
  AppleTeamUserPatch,
} from '@/lib/stores/apple/types';
import { isStoreError } from '@/lib/stores/errors';
import type { PlayDeveloperUser, PlayGrant } from '@/lib/stores/google/types';
import { registry } from '@/lib/stores/registry';
import { db } from '@/lib/db';
import { type StoreAccountRow, storeApps } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { loadAccountRow } from './accounts';
import { runAccountAction } from './common';

/**
 * Store-account users (design v2-rework §4.8): Apple team users and invitations, Google developer-account users
 * and per-app grants. Every read is on demand and never cached (ADR-0015); every mutation is one
 * `runAccountAction` whose `check` re-reads the list and re-checks the pure domain guard. Admin-only (the
 * actions call requireAdmin, runAccountAction refuses a non-admin actor). Emails go only into audit targets;
 * Apple users are addressed by id in params.
 */

export type StoreUsersView =
  | { store: 'apple'; state: 'ready'; users: AppleTeamUser[]; invitations: AppleTeamInvitation[]; apps: AppleAppSummary[] }
  | { store: 'google'; state: 'ready'; developerId: string; users: PlayDeveloperUser[]; packages: { packageName: string; name: string }[] }
  | { store: Store; state: 'setup'; reason: 'forbidden' | 'no_developer_id'; hint: { title: string; steps: string[] } };

export const NO_DEVELOPER_ID_HINT = {
  title: 'Enter the Developer ID',
  steps: [
    'Open any page of the Play Console and copy the number after /developers/ in the URL.',
    'Enter it as the Developer ID on the account page.',
    'Reload this page.',
  ],
};

function writeUsersAccess(accountId: string, status: 'ok' | 'forbidden'): void {
  patchAccountHealth(accountId, (h) => ({ ...h, usersAccess: { status, at: Date.now() } }));
}

const isPermission = (e: unknown): boolean => isStoreError(e) && e.toJSON().kind === 'permission';

/** On demand. A permission StoreError and a missing Developer ID are a setup view, not an error. */
export async function getStoreUsers(accountId: string): Promise<StoreUsersView> {
  const account = loadAccountRow(accountId);
  if (account.store === 'apple') {
    const store = registry.apple(account);
    try {
      const [users, invitations, apps] = await Promise.all([store.listTeamUsers(), store.listTeamInvitations(), store.listApps()]);
      writeUsersAccess(account.id, 'ok');
      return {
        store: 'apple',
        state: 'ready',
        users: [...users].sort((a, b) => a.username.localeCompare(b.username)),
        invitations: [...invitations].sort((a, b) => a.email.localeCompare(b.email)),
        apps: [...apps].sort((a, b) => a.name.localeCompare(b.name)),
      };
    } catch (e) {
      if (!isPermission(e)) throw e;
      writeUsersAccess(account.id, 'forbidden');
      return { store: 'apple', state: 'setup', reason: 'forbidden', hint: STORE_USER_SETUP.apple };
    }
  }
  const developerId = account.developerId;
  if (!developerId) return { store: 'google', state: 'setup', reason: 'no_developer_id', hint: NO_DEVELOPER_ID_HINT };
  try {
    const users = await registry.google(account).listDeveloperUsers(developerId);
    writeUsersAccess(account.id, 'ok');
    const packages = db()
      .select({ packageName: storeApps.storeRef, name: storeApps.name })
      .from(storeApps)
      .where(eq(storeApps.storeAccountId, account.id))
      .all()
      .sort((a, b) => a.name.localeCompare(b.name));
    return { store: 'google', state: 'ready', developerId, users: [...users].sort((a, b) => a.email.localeCompare(b.email)), packages };
  } catch (e) {
    if (!isPermission(e)) throw e;
    writeUsersAccess(account.id, 'forbidden');
    return { store: 'google', state: 'setup', reason: 'forbidden', hint: STORE_USER_SETUP.google };
  }
}

// ── Apple ──────────────────────────────────────────────────────────────────────────────────────────────────

const RELOAD = 'The list changed: reload the page and try again';
const sameEmail = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

function findAppleUser(users: AppleTeamUser[], userId: string): AppleTeamUser {
  const user = users.find((u) => u.id === userId);
  if (!user) throw new GuardError(`User not found. ${RELOAD}`);
  return user;
}

/**
 * Best-effort email for an audit target that is fixed before the fresh read of `check`. Never for a non-admin
 * actor (no store read before the admin check). A failure here is not an error: the target falls back to the id
 * and `check` reads (and audits) the failure itself.
 */
async function appleTargetEmail(actor: Actor, accountId: string, kind: 'user' | 'invitation', id: string): Promise<string | null> {
  if (actor.role !== 'admin') return null;
  try {
    const account = loadAccountRow(accountId);
    if (account.store !== 'apple') return null;
    const store = registry.apple(account);
    if (kind === 'user') return (await store.listTeamUsers()).find((u) => u.id === id)?.username ?? null;
    return (await store.listTeamInvitations()).find((i) => i.id === id)?.email ?? null;
  } catch {
    return null;
  }
}

export function inviteAppleUser(actor: Actor, accountId: string, input: AppleTeamInviteInput): Promise<void> {
  const email = input.email.trim();
  const visibleAppIds = input.allAppsVisible ? [] : input.visibleAppIds;
  return runAccountAction({
    actor,
    storeAccountId: accountId,
    store: 'apple',
    action: 'apple.user.invite',
    target: (a) => `${a.label} · invite ${email}`,
    params: {
      roles: input.roles,
      allAppsVisible: input.allAppsVisible,
      provisioningAllowed: input.provisioningAllowed,
      ...(input.allAppsVisible ? {} : { visibleAppIds }),
    },
    check: async ({ store }) => {
      const refusal = appleRolesRefusal({ ...input, visibleAppIds: input.allAppsVisible ? undefined : visibleAppIds });
      if (refusal) throw new GuardError(refusal);
      const [users, invitations] = await Promise.all([store.listTeamUsers(), store.listTeamInvitations()]);
      if (users.some((u) => sameEmail(u.username, email))) throw new GuardError(`${email} is already a user of this team`);
      if (invitations.some((i) => sameEmail(i.email, email))) throw new GuardError(`${email} is already invited`);
    },
    run: async ({ store }) => {
      await store.inviteTeamUser({ ...input, email, visibleAppIds });
    },
  });
}

/**
 * `patch.visibleAppIds` is defined only when the admin changed the app list (the form's "apps changed" flag): a
 * role-only change sends no app list. For a user whose list was truncated, the complete list is loaded first and
 * the patch is (complete list − unticked shown apps + ticked apps), so apps past the first 50 survive.
 */
export async function updateAppleUser(actor: Actor, accountId: string, userId: string, patch: AppleTeamUserPatch): Promise<void> {
  const email = await appleTargetEmail(actor, accountId, 'user', userId);
  let finalPatch: AppleTeamUserPatch = patch;
  // check fills `rolesFrom` from the fresh read; the audit row reads these params when it is inserted, after check.
  const params: Record<string, unknown> = {
    userId,
    rolesTo: patch.roles,
    allAppsVisible: patch.allAppsVisible,
    provisioningAllowed: patch.provisioningAllowed,
    ...(patch.visibleAppIds !== undefined && !patch.allAppsVisible ? { visibleAppIds: patch.visibleAppIds } : {}),
  };
  return runAccountAction({
    actor,
    storeAccountId: accountId,
    store: 'apple',
    action: 'apple.user.update',
    target: (a) => `${a.label} · ${email ?? userId}`,
    params,
    check: async ({ store }) => {
      const user = findAppleUser(await store.listTeamUsers(), userId);
      const refusal = appleUserRefusal(user) ?? appleRolesRefusal(patch);
      if (refusal) throw new GuardError(refusal);
      params.rolesFrom = user.roles;
      finalPatch = patch;
      if (patch.visibleAppIds !== undefined && !patch.allAppsVisible && user.visibleAppsTruncated) {
        let complete: string[];
        try {
          complete = (await store.listUserVisibleApps(userId)).map((a) => a.id);
        } catch (e) {
          if (isPermission(e)) throw e;
          throw new GuardError('Edit app access in App Store Connect: the complete app list of this user could not be loaded');
        }
        const shown = user.visibleApps.map((a) => a.id);
        const ticked = new Set(patch.visibleAppIds);
        const unticked = new Set(shown.filter((id) => !ticked.has(id)));
        const merged = [...new Set([...complete.filter((id) => !unticked.has(id)), ...patch.visibleAppIds])];
        finalPatch = { ...patch, visibleAppIds: merged };
        params.visibleAppIds = merged;
      }
    },
    run: async ({ store }) => {
      await store.updateTeamUser(userId, finalPatch);
    },
  });
}

/** C2: `confirm` must be the user's email, compared against the fresh list. */
export async function removeAppleUser(actor: Actor, accountId: string, userId: string, confirm: string): Promise<void> {
  const email = await appleTargetEmail(actor, accountId, 'user', userId);
  const params: Record<string, unknown> = { userId };
  return runAccountAction({
    actor,
    storeAccountId: accountId,
    store: 'apple',
    action: 'apple.user.remove',
    target: (a) => `${a.label} · remove ${email ?? userId}`,
    params,
    check: async ({ store }) => {
      const user = findAppleUser(await store.listTeamUsers(), userId);
      const refusal = appleUserRefusal(user);
      if (refusal) throw new GuardError(refusal);
      if (!sameEmail(confirm, user.username)) throw new GuardError('Type the email of the user to confirm');
      params.roles = user.roles;
    },
    run: async ({ store }) => {
      await store.removeTeamUser(userId);
    },
  });
}

export async function cancelAppleInvitation(actor: Actor, accountId: string, invitationId: string): Promise<void> {
  const email = await appleTargetEmail(actor, accountId, 'invitation', invitationId);
  const params: Record<string, unknown> = { invitationId };
  return runAccountAction({
    actor,
    storeAccountId: accountId,
    store: 'apple',
    action: 'apple.user.invitation_cancel',
    target: (a) => `${a.label} · cancel invitation ${email ?? invitationId}`,
    params,
    check: async ({ store }) => {
      const invitation = (await store.listTeamInvitations()).find((i) => i.id === invitationId);
      if (!invitation) throw new GuardError(`Invitation not found. ${RELOAD}`);
      params.roles = invitation.roles;
    },
    run: async ({ store }) => {
      await store.cancelTeamInvitation(invitationId);
    },
  });
}

// ── Google ─────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Read inside `check`, from the account runAccountAction loaded: the refusal is then audited and comes after the
 * store and admin checks. The id is also written to the audit params.
 */
function developerIdOf(account: StoreAccountRow, params: Record<string, unknown>): string {
  const id = account.developerId;
  if (!id) throw new GuardError('Enter the Developer ID on the account page first');
  params.developerId = id;
  return id;
}

function findPlayUser(users: PlayDeveloperUser[], email: string): PlayDeveloperUser {
  const user = users.find((u) => sameEmail(u.email, email));
  if (!user) throw new GuardError(`User not found. ${RELOAD}`);
  return user;
}

/** New values must be in the catalogue and not deprecated; values the user already holds are preserved as they are. */
function newPermissionsRefusal(next: readonly string[], existing: readonly string[], catalogue: readonly PlayPermissionEntry[]): string | null {
  for (const value of next) {
    if (existing.includes(value)) continue;
    const entry = catalogue.find((c) => c.value === value);
    if (!entry) return `Unknown permission ${value}`;
    if (entry.deprecated) return `The permission ${value} is deprecated and cannot be newly granted`;
  }
  return null;
}

const unique = (values: readonly string[]): string[] => [...new Set(values)];

/** Multi-step in one audit row: createDeveloperUser, then one createGrant per grant. */
export async function invitePlayUser(
  actor: Actor,
  accountId: string,
  input: { email: string; permissions: string[]; grants: PlayGrant[] },
): Promise<void> {
  let developerId = '';
  const email = input.email.trim();
  const permissions = unique(input.permissions);
  const grants = input.grants.map((g) => ({ packageName: g.packageName, appLevelPermissions: unique(g.appLevelPermissions) }));
  const params: Record<string, unknown> = { permissions, grantPackages: grants.map((g) => g.packageName), steps: 1 + grants.length };
  return runAccountAction({
    actor,
    storeAccountId: accountId,
    store: 'google',
    action: 'google.user.invite',
    target: (a) => `${a.label} · invite ${email}`,
    params,
    check: async ({ account, store }) => {
      developerId = developerIdOf(account, params);
      const refusal =
        newPermissionsRefusal(permissions, [], PLAY_DEVELOPER_PERMISSIONS) ??
        grants.map((g) => newPermissionsRefusal(g.appLevelPermissions, [], PLAY_APP_PERMISSIONS)).find((r) => r !== null) ??
        null;
      if (refusal) throw new GuardError(refusal);
      if (grants.some((g) => g.packageName === '' || g.appLevelPermissions.length === 0)) {
        throw new GuardError('Every app grant needs a package and at least one permission');
      }
      if (new Set(grants.map((g) => g.packageName)).size !== grants.length) throw new GuardError('An app is listed twice');
      const users = await store.listDeveloperUsers(developerId);
      if (users.some((u) => sameEmail(u.email, email))) throw new GuardError(`${email} already has access to this developer account`);
    },
    run: async ({ store, onProgress }) => {
      const planned = 1 + grants.length;
      let done = 0;
      await onProgress({ planned, done });
      try {
        await store.createDeveloperUser(developerId, { email, developerAccountPermissions: permissions });
        done = 1;
        await onProgress({ planned, done });
        for (const grant of grants) {
          await store.createGrant(developerId, email, grant);
          done += 1;
          await onProgress({ planned, done });
        }
      } catch (e) {
        await onProgress({ planned, done, failedStep: done === 0 ? 'createDeveloperUser' : `createGrant ${grants[done - 1]?.packageName ?? ''}`.trim() });
        throw e;
      }
    },
  });
}

export async function updatePlayUser(actor: Actor, accountId: string, email: string, permissions: string[]): Promise<void> {
  let developerId = '';
  const next = unique(permissions);
  const params: Record<string, unknown> = { permissionsTo: next };
  let target = email;
  return runAccountAction({
    actor,
    storeAccountId: accountId,
    store: 'google',
    action: 'google.user.update',
    target: (a) => `${a.label} · ${email}`,
    params,
    check: async ({ account, store }) => {
      developerId = developerIdOf(account, params);
      const user = findPlayUser(await store.listDeveloperUsers(developerId), email);
      const refusal =
        playUserRefusal(user, account.keyIdentity, 'update', next) ??
        newPermissionsRefusal(next, user.developerAccountPermissions, PLAY_DEVELOPER_PERMISSIONS);
      if (refusal) throw new GuardError(refusal);
      params.permissionsFrom = user.developerAccountPermissions;
      target = user.email;
    },
    run: async ({ store }) => {
      await store.updateDeveloperUser(developerId, target, next);
    },
  });
}

/** C2: `confirm` must be the user's email. */
export async function removePlayUser(actor: Actor, accountId: string, email: string, confirm: string): Promise<void> {
  let developerId = '';
  const params: Record<string, unknown> = {};
  let target = email;
  return runAccountAction({
    actor,
    storeAccountId: accountId,
    store: 'google',
    action: 'google.user.remove',
    target: (a) => `${a.label} · remove ${email}`,
    params,
    check: async ({ account, store }) => {
      developerId = developerIdOf(account, params);
      const user = findPlayUser(await store.listDeveloperUsers(developerId), email);
      const refusal = playUserRefusal(user, account.keyIdentity, 'remove');
      if (refusal) throw new GuardError(refusal);
      if (!sameEmail(confirm, user.email)) throw new GuardError('Type the email of the user to confirm');
      target = user.email;
    },
    run: async ({ store }) => {
      await store.deleteDeveloperUser(developerId, target);
    },
  });
}

/** create / update / delete is picked from the fresh list; `appLevelPermissions: null` deletes the grant. */
export async function setPlayGrant(
  actor: Actor,
  accountId: string,
  email: string,
  grant: PlayGrant | { packageName: string; appLevelPermissions: null },
): Promise<void> {
  let developerId = '';
  const next = grant.appLevelPermissions === null ? null : unique(grant.appLevelPermissions);
  const params: Record<string, unknown> = { packageName: grant.packageName, op: next === null ? 'delete' : 'set', permissions: next ?? [] };
  let op: 'create' | 'update' | 'delete' = 'update';
  let target = email;
  return runAccountAction({
    actor,
    storeAccountId: accountId,
    store: 'google',
    action: 'google.grant.set',
    target: (a) => `${a.label} · ${email} · ${grant.packageName}`,
    params,
    check: async ({ account, store }) => {
      developerId = developerIdOf(account, params);
      const user = findPlayUser(await store.listDeveloperUsers(developerId), email);
      const refusal = playUserRefusal(user, account.keyIdentity, 'grant');
      if (refusal) throw new GuardError(refusal);
      const existing = user.grants.find((g) => g.packageName === grant.packageName);
      if (next === null) {
        if (!existing) throw new GuardError(`There is no grant for ${grant.packageName}. ${RELOAD}`);
        op = 'delete';
      } else {
        if (next.length === 0) throw new GuardError('Choose at least one permission, or remove the grant');
        const bad = newPermissionsRefusal(next, existing?.appLevelPermissions ?? [], PLAY_APP_PERMISSIONS);
        if (bad) throw new GuardError(bad);
        op = existing ? 'update' : 'create';
      }
      params.op = op;
      target = user.email;
    },
    run: async ({ store }) => {
      if (op === 'delete') await store.deleteGrant(developerId, target, grant.packageName);
      else if (op === 'create') await store.createGrant(developerId, target, { packageName: grant.packageName, appLevelPermissions: next ?? [] });
      else await store.updateGrant(developerId, target, grant.packageName, next ?? []);
    },
  });
}
