import type { GoogleUserMethods } from '@/lib/stores/google/interface';
import type { PlayDeveloperUser, PlayGrant } from '@/lib/stores/google/types';
import type { MockBegin, MockPlayDeveloper } from './fixture';
import { clone, mockError, yieldTurn } from './world';

/**
 * MOCK Play developer-account users (design v2-rework §2.5). The same call shapes as LIVE google/live/users.ts, on
 * `world.playDeveloper`. No edit and no edit lock (ADR-0013 does not apply to user calls). Every mutation is
 * visible in the next listDeveloperUsers. One developer account serves every mock account.
 */

/** an invitation created by the mock expires after this long (mock clock) */
const INVITATION_DAYS = 7;

const sameEmail = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function createMockGoogleUserMethods(begin: MockBegin): GoogleUserMethods {
  /** preamble + the developer account of the call: another id → not_found, no user management → permission */
  async function open(op: string, args: unknown[], developerId: string) {
    const w = begin(op, args);
    await yieldTurn();
    const dev: MockPlayDeveloper = w.playDeveloper;
    if (developerId !== dev.developerId) {
      throw mockError('google', op, 'not_found', `Developer account not found: ${developerId}.`, { code: 'notFound', httpStatus: 404 });
    }
    if (!dev.canManageUsers) {
      throw mockError('google', op, 'permission', 'The caller does not have permission', { code: 'forbidden', httpStatus: 403 });
    }
    return { w, dev };
  }

  function userOf(op: string, dev: MockPlayDeveloper, email: string): PlayDeveloperUser {
    const user = dev.users.find((u) => sameEmail(u.email, email));
    if (!user) throw mockError('google', op, 'not_found', 'User not found.', { code: 'notFound', httpStatus: 404 });
    return user;
  }

  /** a partial user (the owner) cannot be changed or removed through the API */
  function manageable(op: string, user: PlayDeveloperUser): PlayDeveloperUser {
    if (user.partial) {
      throw mockError('google', op, 'permission', 'This user cannot be managed through the API.', { code: 'forbidden', httpStatus: 403 });
    }
    return user;
  }

  function grantIndex(op: string, user: PlayDeveloperUser, packageName: string): number {
    const i = user.grants.findIndex((g) => g.packageName === packageName);
    if (i < 0) throw mockError('google', op, 'not_found', 'Grant not found.', { code: 'notFound', httpStatus: 404 });
    return i;
  }

  return {
    async listDeveloperUsers(developerId) {
      const { dev } = await open('listDeveloperUsers', [developerId], developerId);
      return clone(dev.users);
    },

    async createDeveloperUser(developerId, input) {
      const op = 'createDeveloperUser';
      const { w, dev } = await open(op, [developerId, input], developerId);
      if (!/^[^@\s]+@[^@\s]+$/.test(input.email)) {
        throw mockError('google', op, 'validation', 'Invalid email address.', { code: 'INVALID_ARGUMENT', httpStatus: 400 });
      }
      if (dev.users.some((u) => sameEmail(u.email, input.email))) {
        throw mockError('google', op, 'state_conflict', 'The user already exists.', { code: 'ALREADY_EXISTS', httpStatus: 409 });
      }
      const user: PlayDeveloperUser = {
        email: input.email,
        accessState: 'INVITED',
        developerAccountPermissions: [...input.developerAccountPermissions],
        grants: [],
        partial: false,
        expirationTime: new Date(w.clock() + INVITATION_DAYS * 86_400_000).toISOString(),
      };
      dev.users.push(user);
      return clone(user);
    },

    async updateDeveloperUser(developerId, email, developerAccountPermissions) {
      const op = 'updateDeveloperUser';
      const { dev } = await open(op, [developerId, email, developerAccountPermissions], developerId);
      const user = manageable(op, userOf(op, dev, email));
      user.developerAccountPermissions = [...developerAccountPermissions];
      return clone(user);
    },

    async deleteDeveloperUser(developerId, email) {
      const op = 'deleteDeveloperUser';
      const { dev } = await open(op, [developerId, email], developerId);
      const user = manageable(op, userOf(op, dev, email));
      dev.users.splice(dev.users.indexOf(user), 1);
    },

    async createGrant(developerId, email, grant) {
      const op = 'createGrant';
      const { dev } = await open(op, [developerId, email, grant], developerId);
      const user = userOf(op, dev, email);
      if (user.grants.some((g) => g.packageName === grant.packageName)) {
        throw mockError('google', op, 'state_conflict', 'The grant already exists.', { code: 'ALREADY_EXISTS', httpStatus: 409 });
      }
      const created: PlayGrant = { packageName: grant.packageName, appLevelPermissions: [...grant.appLevelPermissions] };
      user.grants.push(created);
      return clone(created);
    },

    async updateGrant(developerId, email, packageName, appLevelPermissions) {
      const op = 'updateGrant';
      const { dev } = await open(op, [developerId, email, packageName, appLevelPermissions], developerId);
      const user = userOf(op, dev, email);
      const grant = user.grants[grantIndex(op, user, packageName)] as PlayGrant;
      grant.appLevelPermissions = [...appLevelPermissions];
      return clone(grant);
    },

    async deleteGrant(developerId, email, packageName) {
      const op = 'deleteGrant';
      const { dev } = await open(op, [developerId, email, packageName], developerId);
      const user = userOf(op, dev, email);
      user.grants.splice(grantIndex(op, user, packageName), 1);
    },
  };
}
