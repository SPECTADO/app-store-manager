import { describe, expect, it } from 'vitest';
import { aDeveloperUser, aTeamUser } from '@/test/builders';
import fixture from './__fixtures__/play-permission-enums.json';
import {
  APPLE_ASSIGNABLE_ROLES,
  APPLE_LIMITABLE_ROLES,
  APPLE_ROLE_LABELS,
  PLAY_APP_PERMISSIONS,
  PLAY_DEVELOPER_PERMISSIONS,
  STORE_USER_SETUP,
  appleRolesRefusal,
  appleUserRefusal,
  playUserRefusal,
} from './store-users';

describe('Play permission catalogues', () => {
  it('equal the discovery-document enums of the fixture exactly', () => {
    expect(PLAY_DEVELOPER_PERMISSIONS.map((p) => p.value)).toEqual(fixture.developerAccountPermissions);
    expect(PLAY_APP_PERMISSIONS.map((p) => p.value)).toEqual(fixture.appLevelPermissions);
    expect(fixture.developerAccountPermissions).toHaveLength(20);
    expect(fixture.appLevelPermissions).toHaveLength(14);
  });
  it('has no UNSPECIFIED value, no duplicate, a label for each, and the known deprecations', () => {
    for (const list of [PLAY_DEVELOPER_PERMISSIONS, PLAY_APP_PERMISSIONS]) {
      expect(list.some((p) => p.value.includes('UNSPECIFIED'))).toBe(false);
      expect(new Set(list.map((p) => p.value)).size).toBe(list.length);
      expect(list.every((p) => p.label.length > 0)).toBe(true);
    }
    expect(PLAY_DEVELOPER_PERMISSIONS.filter((p) => p.deprecated).map((p) => p.value)).toEqual(['CAN_SEE_ALL_APPS', 'CAN_CHANGE_MANAGED_PLAY_SETTING_GLOBAL']);
    expect(PLAY_APP_PERMISSIONS.filter((p) => p.deprecated).map((p) => p.value)).toEqual(['CAN_ACCESS_APP']);
    expect(PLAY_DEVELOPER_PERMISSIONS.find((p) => p.value === 'CAN_MANAGE_PERMISSIONS_GLOBAL')?.label).toBe('Admin (all permissions)');
  });
});

describe('Apple roles', () => {
  it('assignable = every role but ACCOUNT_HOLDER; limitable is the five-role allow-list', () => {
    expect(APPLE_ASSIGNABLE_ROLES).toHaveLength(Object.keys(APPLE_ROLE_LABELS).length - 1);
    expect(APPLE_ASSIGNABLE_ROLES).not.toContain('ACCOUNT_HOLDER');
    expect([...APPLE_LIMITABLE_ROLES].sort()).toEqual(['APP_MANAGER', 'CUSTOMER_SUPPORT', 'DEVELOPER', 'MARKETING', 'SALES']);
  });
  it('appleUserRefusal blocks the Account Holder only', () => {
    expect(appleUserRefusal(aTeamUser({ roles: ['ACCOUNT_HOLDER', 'ADMIN'] }))).toBe('The Account Holder is managed by Apple');
    expect(appleUserRefusal(aTeamUser({ roles: ['ADMIN'] }))).toBeNull();
  });
  const base = { roles: ['DEVELOPER'] as never[], allAppsVisible: true, provisioningAllowed: false };
  it('appleRolesRefusal', () => {
    expect(appleRolesRefusal({ ...base, roles: [] })).toMatch(/at least one role/);
    expect(appleRolesRefusal({ ...base, roles: ['ACCOUNT_HOLDER'] })).toMatch(/ACCOUNT_HOLDER/);
    expect(appleRolesRefusal({ ...base, roles: ['NOPE' as never] })).toMatch(/NOPE/);
    expect(appleRolesRefusal({ ...base, roles: ['ADMIN'] })).toBeNull();
    expect(appleRolesRefusal({ ...base, allAppsVisible: false, roles: ['ADMIN'] })).toMatch(/limited only/);
    expect(appleRolesRefusal({ ...base, allAppsVisible: false, roles: ['DEVELOPER', 'FINANCE'] })).toMatch(/limited only/);
    expect(appleRolesRefusal({ ...base, allAppsVisible: false, provisioningAllowed: true })).toMatch(/Provisioning/);
    expect(appleRolesRefusal({ ...base, allAppsVisible: false, visibleAppIds: [] })).toMatch(/at least one app/);
    expect(appleRolesRefusal({ ...base, allAppsVisible: false, visibleAppIds: ['1'] })).toBeNull();
    expect(appleRolesRefusal({ ...base, allAppsVisible: false })).toBeNull();
    for (const r of APPLE_LIMITABLE_ROLES) expect(appleRolesRefusal({ ...base, roles: [r], allAppsVisible: false, visibleAppIds: ['1'] })).toBeNull();
  });
});

describe('playUserRefusal', () => {
  const sa = 'tool@proj.iam.gserviceaccount.com';
  const other = aDeveloperUser({ email: 'dev@example.com' });
  const self = aDeveloperUser({ email: 'Tool@Proj.iam.gserviceaccount.com' });
  it('refuses a partial user', () => {
    for (const op of ['update', 'remove', 'grant'] as const) {
      expect(playUserRefusal(aDeveloperUser({ partial: true }), sa, op)).toBe('This user cannot be managed through the API');
    }
  });
  it('allows other users for every op', () => {
    for (const op of ['update', 'remove', 'grant'] as const) expect(playUserRefusal(other, sa, op, [])).toBeNull();
  });
  it('self-lockout: remove and every grant op are refused, case-insensitively', () => {
    expect(playUserRefusal(self, sa, 'remove')).toBe('This would lock the tool out');
    expect(playUserRefusal(self, sa, 'grant')).toBe('This would lock the tool out');
  });
  it('self-lockout: update refused only when next drops the admin permission', () => {
    expect(playUserRefusal(self, sa, 'update', ['CAN_VIEW_FINANCIAL_DATA_GLOBAL'])).toBe('This would lock the tool out');
    expect(playUserRefusal(self, sa, 'update', [])).toBe('This would lock the tool out');
    expect(playUserRefusal(self, sa, 'update', ['CAN_MANAGE_PERMISSIONS_GLOBAL', 'CAN_EDIT_GAMES_GLOBAL'])).toBeNull();
    expect(playUserRefusal(self, sa, 'update')).toBeNull();
  });
});

describe('STORE_USER_SETUP', () => {
  it('names the team key (Apple) and the service account permission (Google)', () => {
    expect(STORE_USER_SETUP.apple.title).toBe('Store-account users need a team key with the Admin role');
    expect(STORE_USER_SETUP.apple.steps.join(' ')).toMatch(/team key \(not an individual key/);
    expect(STORE_USER_SETUP.google.title).toBe('The service account cannot manage users');
    expect(STORE_USER_SETUP.google.steps.join(' ')).toMatch(/Admin \(all permissions\)/);
    expect(STORE_USER_SETUP.google.steps.join(' ')).toMatch(/48 hours/);
  });
});
