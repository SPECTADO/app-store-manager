import { z } from 'zod';
import { StoreError } from '@/lib/stores/errors';
import type { GoogleUserMethods } from '@/lib/stores/google/interface';
import type { PlayDeveloperUser, PlayGrant } from '@/lib/stores/google/types';
import { type PlayClient, seg } from './client';

/**
 * LIVE Play developer-account users (design v2-rework §2.4; ADR-0025). The users API sits on the developer account,
 * not on an app: no edit, no edit lock (ADR-0013 does not apply). There is no users.get and no grants.list, so
 * every read is users.list. The path templates carry no email, so no address reaches a log line.
 */

/** users.list pages followed at most (pageSize=-1 asks for everything; this only bounds a misbehaving server) */
const MAX_PAGES = 20;

const strings = z.array(z.string()).optional();
const grantSchema = z.object({ packageName: z.string().optional(), appLevelPermissions: strings });
const userSchema = z.object({
  name: z.string().optional(),
  email: z.string().optional(),
  accessState: z.string().optional(),
  developerAccountPermissions: strings,
  grants: z.array(grantSchema).optional(),
  partial: z.boolean().optional(),
  expirationTime: z.string().optional(),
});
const usersListSchema = z.object({ users: z.array(userSchema).optional(), nextPageToken: z.string().optional() });

function unexpected(op: string, what: string): StoreError {
  const detail = `Unexpected response from Google Play (${what})`;
  return new StoreError({ kind: 'unknown', store: 'google', op, message: detail, details: [{ detail }] });
}

function parse<T>(op: string, what: string, schema: z.ZodType<T>, json: unknown): T {
  const r = schema.safeParse(json ?? {});
  if (!r.success) throw unexpected(op, what);
  return r.data;
}

function toGrant(g: z.infer<typeof grantSchema>, fallbackPackage = ''): PlayGrant {
  return { packageName: g.packageName ?? fallbackPackage, appLevelPermissions: g.appLevelPermissions ?? [] };
}

/** The tail of `developers/{id}/users/{email}` is percent-encoded; the `email` attribute never is. */
function emailFromName(name: string | undefined): string | undefined {
  const tail = name?.split('/users/')[1];
  if (!tail) return undefined;
  try {
    return decodeURIComponent(tail);
  } catch {
    return tail; // a bare '%' that is not an escape: the tail is the address itself
  }
}

/** accessState passes through as the API string; the email is used verbatim and falls back to the tail of `name` */
function toUser(op: string, u: z.infer<typeof userSchema>): PlayDeveloperUser {
  const email = u.email ?? emailFromName(u.name);
  if (!email) throw unexpected(op, 'users');
  return {
    email,
    accessState: u.accessState ?? '',
    developerAccountPermissions: u.developerAccountPermissions ?? [],
    grants: (u.grants ?? []).map((g) => toGrant(g)),
    partial: u.partial ?? false,
    expirationTime: u.expirationTime ?? null,
  };
}

export function createPlayUserMethods(client: PlayClient): GoogleUserMethods {
  const usersPath = (developerId: string) => `developers/${seg(developerId)}/users`;
  const userPath = (developerId: string, email: string) => `${usersPath(developerId)}/${seg(email)}`;
  const grantPath = (developerId: string, email: string, pkg: string) => `${userPath(developerId, email)}/grants/${seg(pkg)}`;

  return {
    async listDeveloperUsers(developerId) {
      const op = 'listDeveloperUsers';
      const out: PlayDeveloperUser[] = [];
      let pageToken: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const json = await client.request(op, {
          method: 'GET',
          path: usersPath(developerId),
          pathTemplate: 'developers/{developer}/users',
          query: pageToken ? { pageSize: '-1', pageToken } : { pageSize: '-1' },
        });
        const list = parse(op, 'users.list', usersListSchema, json);
        out.push(...(list.users ?? []).map((u) => toUser(op, u)));
        if (!list.nextPageToken) break;
        pageToken = list.nextPageToken;
      }
      return out;
    },

    async createDeveloperUser(developerId, input) {
      const op = 'createDeveloperUser';
      const json = await client.request(op, {
        method: 'POST',
        path: usersPath(developerId),
        pathTemplate: 'developers/{developer}/users',
        body: { email: input.email, developerAccountPermissions: input.developerAccountPermissions },
      });
      return toUser(op, { email: input.email, ...parse(op, 'users.create', userSchema, json) });
    },

    async updateDeveloperUser(developerId, email, developerAccountPermissions) {
      const op = 'updateDeveloperUser';
      const json = await client.request(op, {
        method: 'PATCH',
        path: userPath(developerId, email),
        pathTemplate: 'developers/{developer}/users/{email}',
        query: { updateMask: 'developerAccountPermissions' },
        body: { developerAccountPermissions },
      });
      return toUser(op, { email, ...parse(op, 'users.patch', userSchema, json) });
    },

    async deleteDeveloperUser(developerId, email) {
      await client.request('deleteDeveloperUser', {
        method: 'DELETE',
        path: userPath(developerId, email),
        pathTemplate: 'developers/{developer}/users/{email}',
      });
    },

    async createGrant(developerId, email, grant) {
      const op = 'createGrant';
      const json = await client.request(op, {
        method: 'POST',
        path: `${userPath(developerId, email)}/grants`,
        pathTemplate: 'developers/{developer}/users/{email}/grants',
        body: { packageName: grant.packageName, appLevelPermissions: grant.appLevelPermissions },
      });
      const g = parse(op, 'grants.create', grantSchema, json);
      return { packageName: g.packageName ?? grant.packageName, appLevelPermissions: g.appLevelPermissions ?? grant.appLevelPermissions };
    },

    async updateGrant(developerId, email, packageName, appLevelPermissions) {
      const op = 'updateGrant';
      const json = await client.request(op, {
        method: 'PATCH',
        path: grantPath(developerId, email, packageName),
        pathTemplate: 'developers/{developer}/users/{email}/grants/{packageName}',
        query: { updateMask: 'appLevelPermissions' },
        body: { appLevelPermissions },
      });
      const g = parse(op, 'grants.patch', grantSchema, json);
      return { packageName: g.packageName ?? packageName, appLevelPermissions: g.appLevelPermissions ?? appLevelPermissions };
    },

    async deleteGrant(developerId, email, packageName) {
      await client.request('deleteGrant', {
        method: 'DELETE',
        path: grantPath(developerId, email, packageName),
        pathTemplate: 'developers/{developer}/users/{email}/grants/{packageName}',
      });
    },
  };
}
