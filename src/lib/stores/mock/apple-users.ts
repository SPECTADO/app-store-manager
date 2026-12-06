import { z } from 'zod';
import type { AppleUserMethods } from '@/lib/stores/apple/interface';
import type { AppleTeamInvitation, AppleTeamUser, AppleVisibleApp } from '@/lib/stores/apple/types';
import type { StoreErrorKind } from '@/lib/stores/errors';
import type { MockBegin, MockWorld } from './fixture';
import { clone, mockError, nextId, nowIso } from './world';

/**
 * MOCK Apple team-user methods (design v2-rework §2.5). One team serves every mock account. `begin` is the mock
 * adapter's shared preamble (call log, bad-key auth, due transitions, injected faults).
 */

/** The roles that may be limited to some apps (the mock keeps its own copy; it does not import the domain). */
const LIMITABLE_ROLES: readonly string[] = ['APP_MANAGER', 'DEVELOPER', 'MARKETING', 'SALES', 'CUSTOMER_SUPPORT'];
/** limit[visibleApps]=50 of the LIVE list calls */
const VISIBLE_APPS_LIMIT = 50;
const INVITATION_TTL_MS = 3 * 86_400_000;
const emailSchema = z.email();

export function createMockAppleUserMethods(begin: MockBegin): AppleUserMethods {
  const fail = (op: string, kind: StoreErrorKind, message: string, code: string) =>
    mockError('apple', op, kind, message, { code });

  /** Preamble plus the Admin-role gate of every team-user method. */
  function gate(op: string, args: unknown[]): MockWorld {
    const w = begin(op, args);
    if (!w.appleTeam.canManageUsers) {
      throw fail(op, 'permission', 'This key cannot manage users: it needs the Admin role', 'FORBIDDEN_ERROR');
    }
    return w;
  }

  /** As the list calls return it: at most 50 visible apps, flagged when there are more. */
  function present<T extends { visibleApps: AppleVisibleApp[]; visibleAppsTruncated: boolean }>(user: T): T {
    const out = clone(user);
    out.visibleAppsTruncated = out.visibleApps.length > VISIBLE_APPS_LIMIT;
    out.visibleApps = out.visibleApps.slice(0, VISIBLE_APPS_LIMIT);
    return out;
  }

  function resolveApps(w: MockWorld, op: string, ids: string[]): AppleVisibleApp[] {
    return [...new Set(ids)].map((id) => {
      const app = w.apple[id];
      if (!app) throw fail(op, 'validation', `There is no app with id '${id}'`, 'ENTITY_ERROR.RELATIONSHIP.INVALID');
      return { id, name: app.summary.name };
    });
  }

  function requireLimitable(op: string, roles: string[], allAppsVisible: boolean): void {
    if (allAppsVisible) return;
    const bad = roles.filter((r) => !LIMITABLE_ROLES.includes(r));
    if (bad.length > 0) {
      throw fail(
        op,
        'validation',
        `Access to only some apps is not possible with the role ${bad.join(', ')}`,
        'ENTITY_ERROR.ATTRIBUTE.INVALID',
      );
    }
  }

  return {
    async listTeamUsers() {
      const w = gate('listTeamUsers', []);
      return w.appleTeam.users.map(present);
    },

    async listTeamInvitations() {
      const w = gate('listTeamInvitations', []);
      return w.appleTeam.invitations.map(present);
    },

    async listUserVisibleApps(userId) {
      const op = 'listUserVisibleApps';
      const w = gate(op, [userId]);
      const user = w.appleTeam.users.find((u) => u.id === userId);
      if (!user) throw fail(op, 'not_found', `There is no user with id '${userId}'`, 'NOT_FOUND');
      return clone(user.visibleApps);
    },

    async inviteTeamUser(input): Promise<AppleTeamInvitation> {
      const op = 'inviteTeamUser';
      const w = gate(op, [input]);
      const email = input.email.trim();
      if (!emailSchema.safeParse(email).success) {
        throw fail(op, 'validation', `'${input.email}' is not a valid email address`, 'ENTITY_ERROR.ATTRIBUTE.INVALID');
      }
      const key = email.toLowerCase();
      const taken =
        w.appleTeam.users.some((u) => u.username.toLowerCase() === key) ||
        w.appleTeam.invitations.some((i) => i.email.toLowerCase() === key);
      if (taken) {
        throw fail(op, 'state_conflict', 'A user with this email already exists or is already invited', 'STATE_ERROR');
      }
      if (input.roles.length === 0) {
        throw fail(op, 'validation', 'Choose at least one role', 'ENTITY_ERROR.ATTRIBUTE.REQUIRED');
      }
      requireLimitable(op, input.roles, input.allAppsVisible);
      const visibleApps = input.allAppsVisible ? [] : resolveApps(w, op, input.visibleAppIds);
      const invitation: AppleTeamInvitation = {
        id: nextId(w),
        email,
        firstName: input.firstName,
        lastName: input.lastName,
        roles: [...input.roles],
        allAppsVisible: input.allAppsVisible,
        provisioningAllowed: input.provisioningAllowed,
        visibleApps,
        visibleAppsTruncated: false,
        expirationDate: new Date(Date.parse(nowIso(w)) + INVITATION_TTL_MS).toISOString(),
      };
      w.appleTeam.invitations.push(invitation);
      return present(invitation);
    },

    async updateTeamUser(userId, patch): Promise<AppleTeamUser> {
      const op = 'updateTeamUser';
      const w = gate(op, [userId, patch]);
      const user = w.appleTeam.users.find((u) => u.id === userId);
      if (!user) throw fail(op, 'not_found', `There is no user with id '${userId}'`, 'NOT_FOUND');
      if (user.roles.includes('ACCOUNT_HOLDER') || patch.roles.includes('ACCOUNT_HOLDER')) {
        throw fail(op, 'state_conflict', 'The account holder role cannot be changed', 'STATE_ERROR');
      }
      requireLimitable(op, patch.roles, patch.allAppsVisible);
      const apps =
        !patch.allAppsVisible && patch.visibleAppIds !== undefined ? resolveApps(w, op, patch.visibleAppIds) : null;
      user.roles = [...patch.roles];
      user.allAppsVisible = patch.allAppsVisible;
      user.provisioningAllowed = patch.provisioningAllowed;
      if (patch.allAppsVisible) user.visibleApps = [];
      else if (apps) user.visibleApps = apps; // undefined visibleAppIds leaves the apps unchanged
      return present(user);
    },

    async removeTeamUser(userId) {
      const op = 'removeTeamUser';
      const w = gate(op, [userId]);
      const i = w.appleTeam.users.findIndex((u) => u.id === userId);
      const user = w.appleTeam.users[i];
      if (!user) throw fail(op, 'not_found', `There is no user with id '${userId}'`, 'NOT_FOUND');
      if (user.roles.includes('ACCOUNT_HOLDER')) {
        throw fail(op, 'state_conflict', 'The account holder cannot be removed', 'STATE_ERROR');
      }
      w.appleTeam.users.splice(i, 1);
    },

    async cancelTeamInvitation(invitationId) {
      const op = 'cancelTeamInvitation';
      const w = gate(op, [invitationId]);
      const i = w.appleTeam.invitations.findIndex((x) => x.id === invitationId);
      if (i < 0) throw fail(op, 'not_found', `There is no invitation with id '${invitationId}'`, 'NOT_FOUND');
      w.appleTeam.invitations.splice(i, 1);
    },
  };
}
