import type { AppleTeamUser, AppleTeamUserPatch, AppleUserRole } from '@/lib/stores/apple/types';
import type { PlayDeveloperUser } from '@/lib/stores/google/types';
import type { Store } from './types';

/**
 * Store-account user rules (design v2-rework §3.5, §6.3). Pure. There is no common role vocabulary across the
 * stores: Apple has roles, Google has permission checkboxes.
 */

export const APPLE_ROLE_LABELS: Record<AppleUserRole, string> = {
  ADMIN: 'Admin',
  FINANCE: 'Finance',
  ACCOUNT_HOLDER: 'Account Holder',
  SALES: 'Sales',
  MARKETING: 'Marketing',
  APP_MANAGER: 'App Manager',
  DEVELOPER: 'Developer',
  ACCESS_TO_REPORTS: 'Access to Reports',
  CUSTOMER_SUPPORT: 'Customer Support',
  CREATE_APPS: 'Create Apps',
  CLOUD_MANAGED_DEVELOPER_ID: 'Cloud Managed Developer ID',
  CLOUD_MANAGED_APP_DISTRIBUTION: 'Cloud Managed App Distribution',
  GENERATE_INDIVIDUAL_KEYS: 'Generate Individual Keys',
};

/** Every role but the Account Holder, who is managed by Apple. */
export const APPLE_ASSIGNABLE_ROLES: readonly AppleUserRole[] = (Object.keys(APPLE_ROLE_LABELS) as AppleUserRole[]).filter(
  (r) => r !== 'ACCOUNT_HOLDER',
);

/** Apple lets app access be limited only for these roles (allow-list). */
export const APPLE_LIMITABLE_ROLES: readonly AppleUserRole[] = ['APP_MANAGER', 'DEVELOPER', 'MARKETING', 'SALES', 'CUSTOMER_SUPPORT'];

export interface PlayPermissionEntry {
  value: string;
  label: string;
  /** shown when present, cannot be newly ticked */
  deprecated?: true;
}

/** `User.developerAccountPermissions` of the androidpublisher v3 discovery document (without *_UNSPECIFIED). */
export const PLAY_DEVELOPER_PERMISSIONS: readonly PlayPermissionEntry[] = [
  { value: 'CAN_SEE_ALL_APPS', label: 'View app information and download bulk reports (read-only)', deprecated: true },
  { value: 'CAN_VIEW_FINANCIAL_DATA_GLOBAL', label: 'View financial data, orders and cancellation survey responses' },
  { value: 'CAN_MANAGE_PERMISSIONS_GLOBAL', label: 'Admin (all permissions)' },
  { value: 'CAN_EDIT_GAMES_GLOBAL', label: 'Edit Play Games Services projects' },
  { value: 'CAN_PUBLISH_GAMES_GLOBAL', label: 'Publish Play Games Services projects' },
  { value: 'CAN_REPLY_TO_REVIEWS_GLOBAL', label: 'Reply to reviews' },
  { value: 'CAN_MANAGE_PUBLIC_APKS_GLOBAL', label: 'Release to production, exclude devices, use app signing by Google Play' },
  { value: 'CAN_MANAGE_TRACK_APKS_GLOBAL', label: 'Release to testing tracks' },
  { value: 'CAN_MANAGE_TRACK_USERS_GLOBAL', label: 'Manage testing tracks and edit tester lists' },
  { value: 'CAN_MANAGE_PUBLIC_LISTING_GLOBAL', label: 'Manage store presence' },
  { value: 'CAN_MANAGE_DRAFT_APPS_GLOBAL', label: 'Create, edit and delete draft apps' },
  { value: 'CAN_CREATE_MANAGED_PLAY_APPS_GLOBAL', label: 'Create and publish private apps to your organization' },
  { value: 'CAN_CHANGE_MANAGED_PLAY_SETTING_GLOBAL', label: 'Choose whether apps are public or private to the organization', deprecated: true },
  { value: 'CAN_MANAGE_ORDERS_GLOBAL', label: 'Manage orders and subscriptions' },
  { value: 'CAN_MANAGE_APP_CONTENT_GLOBAL', label: 'Manage policy related pages on all apps' },
  { value: 'CAN_VIEW_NON_FINANCIAL_DATA_GLOBAL', label: 'View app information and download bulk reports (read-only)' },
  { value: 'CAN_VIEW_APP_QUALITY_GLOBAL', label: 'View app quality information on all apps' },
  { value: 'CAN_MANAGE_DEEPLINKS_GLOBAL', label: 'Manage the deep links setup of all apps' },
  { value: 'CAN_VIEW_CONNECTED_APPS_GLOBAL', label: 'View connected apps in the Google Play Console' },
  { value: 'CAN_EDIT_CONNECTED_APPS_GLOBAL', label: 'Edit connected apps in the Google Play Console' },
];

/** `Grant.appLevelPermissions` of the discovery document (without *_UNSPECIFIED); names are never derived. */
export const PLAY_APP_PERMISSIONS: readonly PlayPermissionEntry[] = [
  { value: 'CAN_ACCESS_APP', label: 'View app information (read-only)', deprecated: true },
  { value: 'CAN_VIEW_FINANCIAL_DATA', label: 'View financial data' },
  { value: 'CAN_MANAGE_PERMISSIONS', label: 'Admin (all permissions)' },
  { value: 'CAN_REPLY_TO_REVIEWS', label: 'Reply to reviews' },
  { value: 'CAN_MANAGE_PUBLIC_APKS', label: 'Release to production, exclude devices, use app signing by Google Play' },
  { value: 'CAN_MANAGE_TRACK_APKS', label: 'Release to testing tracks' },
  { value: 'CAN_MANAGE_TRACK_USERS', label: 'Manage testing tracks and edit tester lists' },
  { value: 'CAN_MANAGE_PUBLIC_LISTING', label: 'Manage store presence' },
  { value: 'CAN_MANAGE_DRAFT_APPS', label: 'Edit and delete draft apps' },
  { value: 'CAN_MANAGE_ORDERS', label: 'Manage orders and subscriptions' },
  { value: 'CAN_MANAGE_APP_CONTENT', label: 'Manage policy related pages' },
  { value: 'CAN_VIEW_NON_FINANCIAL_DATA', label: 'View app information (read-only)' },
  { value: 'CAN_VIEW_APP_QUALITY', label: 'View app quality data such as Vitals and Crashes' },
  { value: 'CAN_MANAGE_DEEPLINKS', label: 'Manage the deep links setup of an app' },
];

const PLAY_ADMIN = 'CAN_MANAGE_PERMISSIONS_GLOBAL';
const LOCKOUT = 'This would lock the tool out';

/** The Account Holder is managed by Apple and always keeps admin rights (so no last-Admin guard is needed). */
export function appleUserRefusal(user: AppleTeamUser): string | null {
  return user.roles.includes('ACCOUNT_HOLDER') ? 'The Account Holder is managed by Apple' : null;
}

export function appleRolesRefusal(
  input: Pick<AppleTeamUserPatch, 'roles' | 'allAppsVisible' | 'provisioningAllowed' | 'visibleAppIds'>,
): string | null {
  if (input.roles.length === 0) return 'Choose at least one role';
  const unassignable = input.roles.find((r) => !APPLE_ASSIGNABLE_ROLES.includes(r));
  if (unassignable) return `The role ${unassignable} cannot be assigned`;
  if (!input.allAppsVisible) {
    if (input.roles.some((r) => !APPLE_LIMITABLE_ROLES.includes(r))) {
      return 'App access can be limited only for the App Manager, Developer, Marketing, Sales and Customer Support roles';
    }
    if (input.provisioningAllowed) return 'Provisioning access needs access to all apps';
    if (input.visibleAppIds !== undefined && input.visibleAppIds.length === 0) return 'Choose at least one app';
  }
  return null;
}

/**
 * `serviceAccountEmail` is the account's public `keyIdentity`; no secret is decrypted. The service account itself
 * cannot be removed, cannot lose the global admin permission, and its per-app grants are never touched.
 */
export function playUserRefusal(
  user: PlayDeveloperUser,
  serviceAccountEmail: string,
  op: 'update' | 'remove' | 'grant',
  next?: string[],
): string | null {
  if (user.partial) return 'This user cannot be managed through the API';
  if (user.email.toLowerCase() !== serviceAccountEmail.toLowerCase()) return null;
  if (op === 'remove' || op === 'grant') return LOCKOUT;
  if (next && !next.includes(PLAY_ADMIN)) return LOCKOUT;
  return null;
}

export const STORE_USER_SETUP: Record<Store, { title: string; steps: string[] }> = {
  apple: {
    title: 'Store-account users need a team key with the Admin role',
    steps: [
      'In App Store Connect open Users and Access, then Integrations.',
      'Create a team key (not an individual key: an individual key stops working when its user is removed or loses the role) with the Admin role.',
      'Replace the key on the account page.',
      'Reload this page.',
    ],
  },
  google: {
    title: 'The service account cannot manage users',
    steps: [
      'In the Play Console open Users and permissions and select the service account.',
      'Under Account permissions tick Admin (all permissions). Changes can take up to 48 hours.',
      'Enter the Developer ID on the account page: the number after /developers/ in any Play Console URL.',
      'Reload this page.',
    ],
  },
};
