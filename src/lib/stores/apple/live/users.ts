import { z } from 'zod';
import type { AppleUserMethods } from '@/lib/stores/apple/interface';
import type {
  AppleTeamInvitation,
  AppleTeamUser,
  AppleVisibleApp,
} from '@/lib/stores/apple/types';
import { type AppleClient, type JsonApiDocument, type Resource, indexIncluded, qs, relIds, relTotal, seg } from './client';
import { unexpectedResponse } from './errors';
import { attrs, bool, lookup, str } from './parse';

/**
 * Team users and invitations of App Store Connect (design v2-rework §2.3; ADR-0025). All calls need a team key with
 * the Admin role: Apple answers 403, which the shared error mapping turns into `permission`. Removing a user is
 * never retried (client.send). Personal data (email, names) is returned to the caller and never logged here.
 */

/** limit[visibleApps] of the list calls; a user with more is `visibleAppsTruncated` */
const VISIBLE_APPS_LIMIT = 50;

const userAttrs = z.object({
  username: str,
  email: str,
  firstName: str,
  lastName: str,
  roles: z.array(z.string()).nullish(),
  allAppsVisible: bool,
  provisioningAllowed: bool,
  expirationDate: str,
});
const appNameAttrs = z.object({ name: str });

const USERS_QUERY =
  `limit=200&include=visibleApps&limit[visibleApps]=${VISIBLE_APPS_LIMIT}` +
  '&fields[users]=username,firstName,lastName,roles,allAppsVisible,provisioningAllowed,visibleApps&fields[apps]=name';
const INVITATIONS_QUERY = `limit=200&include=visibleApps&limit[visibleApps]=${VISIBLE_APPS_LIMIT}&fields[apps]=name`;

type Access = Omit<AppleTeamUser, 'id' | 'username'>;

/** Roles, flags and the (possibly partial) visible-apps list of a user or invitation resource. */
function access(r: Resource, inc: Map<string, Resource>, op: string): Access {
  const a = attrs(userAttrs, r, op);
  const ids = relIds(r, 'visibleApps');
  const visibleApps: AppleVisibleApp[] = ids.map((id) => {
    const app = lookup(inc, 'apps', id);
    return { id, name: (app ? attrs(appNameAttrs, app, op).name : null) ?? null };
  });
  const allAppsVisible = a.allAppsVisible ?? false;
  const total = relTotal(r, 'visibleApps');
  return {
    firstName: a.firstName ?? null,
    lastName: a.lastName ?? null,
    roles: a.roles ?? [],
    allAppsVisible,
    provisioningAllowed: a.provisioningAllowed ?? false,
    visibleApps,
    // Apple reports the total of the relationship; without it a full page is treated as possibly cut
    visibleAppsTruncated: !allAppsVisible && (total !== null ? total > ids.length : ids.length >= VISIBLE_APPS_LIMIT),
  };
}

function normalizeUser(r: Resource, inc: Map<string, Resource>, op: string): AppleTeamUser {
  return { id: r.id, username: attrs(userAttrs, r, op).username ?? '', ...access(r, inc, op) };
}

function normalizeInvitation(r: Resource, inc: Map<string, Resource>, op: string): AppleTeamInvitation {
  const a = attrs(userAttrs, r, op);
  // `expirationDate` and the included apps are unconfirmed (§9): missing → null / []
  return { id: r.id, email: a.email ?? '', expirationDate: a.expirationDate ?? null, ...access(r, inc, op) };
}

function onlyOne(doc: JsonApiDocument | null, op: string): Resource {
  const r = doc?.data[0];
  if (!r) throw unexpectedResponse(op, 'missing data');
  return r;
}

const appLinks = (ids: string[]) => ({ data: ids.map((id) => ({ type: 'apps', id })) });

export function createAppleUserMethods(client: AppleClient): AppleUserMethods {
  return {
    async listTeamUsers() {
      const op = 'listTeamUsers';
      const doc = await client.getAll(op, '/v1/users', USERS_QUERY);
      const inc = indexIncluded(doc.included);
      return doc.data.map((r) => normalizeUser(r, inc, op));
    },

    async listTeamInvitations() {
      const op = 'listTeamInvitations';
      const doc = await client.getAll(op, '/v1/userInvitations', INVITATIONS_QUERY);
      const inc = indexIncluded(doc.included);
      return doc.data.map((r) => normalizeInvitation(r, inc, op));
    },

    async listUserVisibleApps(userId) {
      const op = 'listUserVisibleApps';
      const doc = await client.getAll(op, `/v1/users/${seg(userId)}/visibleApps`, qs`limit=200&fields[apps]=name`);
      return doc.data.map((r) => ({ id: r.id, name: attrs(appNameAttrs, r, op).name ?? null }));
    },

    async inviteTeamUser(input) {
      const op = 'inviteTeamUser';
      const data: Record<string, unknown> = {
        type: 'userInvitations',
        attributes: {
          email: input.email,
          firstName: input.firstName,
          lastName: input.lastName,
          roles: input.roles,
          allAppsVisible: input.allAppsVisible,
          provisioningAllowed: input.provisioningAllowed,
        },
      };
      if (!input.allAppsVisible) data.relationships = { visibleApps: appLinks(input.visibleAppIds) };
      const doc = await client.send(op, 'POST', '/v1/userInvitations', { data });
      return normalizeInvitation(onlyOne(doc, op), indexIncluded(doc?.included ?? []), op);
    },

    async updateTeamUser(userId, patch) {
      const op = 'updateTeamUser';
      const data: Record<string, unknown> = {
        type: 'users',
        id: userId,
        attributes: { roles: patch.roles, allAppsVisible: patch.allAppsVisible, provisioningAllowed: patch.provisioningAllowed },
      };
      // a role-only change leaves app access untouched: no relationship unless the complete new list is given
      if (!patch.allAppsVisible && patch.visibleAppIds !== undefined) {
        data.relationships = { visibleApps: appLinks(patch.visibleAppIds) };
      }
      const doc = await client.send(op, 'PATCH', `/v1/users/${seg(userId)}`, { data });
      return normalizeUser(onlyOne(doc, op), indexIncluded(doc?.included ?? []), op);
    },

    async removeTeamUser(userId) {
      // irreversible: client.send never retries
      await client.send('removeTeamUser', 'DELETE', `/v1/users/${seg(userId)}`);
    },

    async cancelTeamInvitation(invitationId) {
      await client.send('cancelTeamInvitation', 'DELETE', `/v1/userInvitations/${seg(invitationId)}`);
    },
  };
}
