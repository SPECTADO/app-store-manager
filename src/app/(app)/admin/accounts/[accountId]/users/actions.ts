'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { type ActionResult, errorResult, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireAdmin } from '@/lib/auth/guards';
import { APPLE_ROLE_LABELS, STORE_USER_SETUP } from '@/lib/domain/store-users';
import type { Store } from '@/lib/domain/types';
import {
  cancelAppleInvitation,
  inviteAppleUser,
  invitePlayUser,
  removeAppleUser,
  removePlayUser,
  setPlayGrant,
  updateAppleUser,
  updatePlayUser,
} from '@/lib/services/store-users';
import type { AppleUserRole } from '@/lib/stores/apple/types';

/** Server actions of the store-user pages (design v2-rework §4.8): requireAdmin → zod → service → revalidate. */

const id = z.string().min(1).max(200);
const email = z.string().trim().max(320).pipe(z.email('Enter a valid email address'));
const role = z.enum(Object.keys(APPLE_ROLE_LABELS) as [AppleUserRole, ...AppleUserRole[]]);
const permission = z.string().min(1).max(100);
const flag = (form: FormData, name: string): boolean => form.get(name) === 'on' || form.get(name) === 'true';
const strings = (form: FormData, name: string): string[] => form.getAll(name).filter((v): v is string => typeof v === 'string');

/** A `permission` StoreError on a mutation carries the setup hint of §6.3. */
function withHint(result: ActionResult, store: Store): ActionResult {
  if (result.ok || result.error.kind !== 'permission') return result;
  const hint = STORE_USER_SETUP[store];
  return errorResult('permission', hint.title, { ...(result.error.code ? { code: result.error.code } : {}), details: hint.steps });
}

async function perform(
  store: Store,
  accountId: string,
  message: string,
  work: () => Promise<void>,
): Promise<ActionResult> {
  try {
    await work();
    revalidatePath(`/admin/accounts/${accountId}/users`);
    revalidatePath('/admin/store-users');
    return okResult(message);
  } catch (e) {
    return withHint(fromStoreError(e), store);
  }
}

const appleAccess = {
  roles: z.array(role).max(20),
  allAppsVisible: z.boolean(),
  provisioningAllowed: z.boolean(),
  visibleAppIds: z.array(id).max(1000),
};

export async function inviteAppleUserAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z
    .object({
      accountId: id,
      email,
      firstName: z.string().trim().min(1, 'Enter the first name').max(100),
      lastName: z.string().trim().min(1, 'Enter the last name').max(100),
      ...appleAccess,
    })
    .safeParse({
      accountId: form.get('accountId'),
      email: form.get('email'),
      firstName: form.get('firstName'),
      lastName: form.get('lastName'),
      roles: strings(form, 'roles'),
      allAppsVisible: flag(form, 'allAppsVisible'),
      provisioningAllowed: flag(form, 'provisioningAllowed'),
      visibleAppIds: strings(form, 'visibleAppIds'),
    });
  if (!parsed.success) return fromZod(parsed.error);
  const { accountId, ...input } = parsed.data;
  return perform('apple', accountId, `Invitation sent to ${input.email}`, () => inviteAppleUser(actor, accountId, input));
}

export async function updateAppleUserAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z
    .object({
      accountId: id,
      userId: id,
      appsChanged: z.boolean(),
      ...appleAccess,
    })
    .safeParse({
      accountId: form.get('accountId'),
      userId: form.get('userId'),
      appsChanged: form.get('appsChanged') === '1',
      roles: strings(form, 'roles'),
      allAppsVisible: flag(form, 'allAppsVisible'),
      provisioningAllowed: flag(form, 'provisioningAllowed'),
      visibleAppIds: strings(form, 'visibleAppIds'),
    });
  if (!parsed.success) return fromZod(parsed.error);
  const { accountId, userId, appsChanged, visibleAppIds, ...rest } = parsed.data;
  // The app list is sent only when the admin changed it; a role-only change leaves the user's apps untouched.
  const patch = { ...rest, ...(appsChanged && !rest.allAppsVisible ? { visibleAppIds } : {}) };
  return perform('apple', accountId, 'User updated', () => updateAppleUser(actor, accountId, userId, patch));
}

export async function removeAppleUserAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z
    .object({ accountId: id, userId: id, confirm: z.string().max(320) })
    .safeParse({ accountId: form.get('accountId'), userId: form.get('userId'), confirm: form.get('confirm') ?? '' });
  if (!parsed.success) return fromZod(parsed.error);
  const { accountId, userId, confirm } = parsed.data;
  return perform('apple', accountId, 'User removed', () => removeAppleUser(actor, accountId, userId, confirm));
}

export async function cancelAppleInvitationAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z
    .object({ accountId: id, invitationId: id })
    .safeParse({ accountId: form.get('accountId'), invitationId: form.get('invitationId') });
  if (!parsed.success) return fromZod(parsed.error);
  const { accountId, invitationId } = parsed.data;
  return perform('apple', accountId, 'Invitation cancelled', () => cancelAppleInvitation(actor, accountId, invitationId));
}

/** Grants of the invite form: fields `grantPackage` (repeated) and `grant:<package>` (permissions of that package). */
function grantsOf(form: FormData): { packageName: string; appLevelPermissions: string[] }[] {
  return strings(form, 'grantPackage')
    .map((packageName) => ({ packageName, appLevelPermissions: strings(form, `grant:${packageName}`) }))
    .filter((g) => g.appLevelPermissions.length > 0);
}

export async function invitePlayUserAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z
    .object({
      accountId: id,
      email,
      permissions: z.array(permission).max(50),
      grants: z.array(z.object({ packageName: z.string().min(1).max(200), appLevelPermissions: z.array(permission).max(50) })).max(500),
    })
    .safeParse({
      accountId: form.get('accountId'),
      email: form.get('email'),
      permissions: strings(form, 'permissions'),
      grants: grantsOf(form),
    });
  if (!parsed.success) return fromZod(parsed.error);
  const { accountId, ...input } = parsed.data;
  return perform('google', accountId, `Invitation sent to ${input.email}`, () => invitePlayUser(actor, accountId, input));
}

export async function updatePlayUserAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z
    .object({ accountId: id, email, permissions: z.array(permission).max(50) })
    .safeParse({ accountId: form.get('accountId'), email: form.get('email'), permissions: strings(form, 'permissions') });
  if (!parsed.success) return fromZod(parsed.error);
  const { accountId, email: userEmail, permissions } = parsed.data;
  return perform('google', accountId, 'Permissions updated', () => updatePlayUser(actor, accountId, userEmail, permissions));
}

export async function removePlayUserAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z
    .object({ accountId: id, email, confirm: z.string().max(320) })
    .safeParse({ accountId: form.get('accountId'), email: form.get('email'), confirm: form.get('confirm') ?? '' });
  if (!parsed.success) return fromZod(parsed.error);
  const { accountId, email: userEmail, confirm } = parsed.data;
  return perform('google', accountId, 'User removed', () => removePlayUser(actor, accountId, userEmail, confirm));
}

/** `remove=1` deletes the grant of `packageName`; otherwise the posted `permissions` become the grant. */
export async function setPlayGrantAction(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const actor = await requireAdmin();
  const parsed = z
    .object({
      accountId: id,
      email,
      packageName: z.string().min(1).max(200),
      remove: z.boolean(),
      permissions: z.array(permission).max(50),
    })
    .safeParse({
      accountId: form.get('accountId'),
      email: form.get('email'),
      packageName: form.get('packageName'),
      remove: form.get('remove') === '1',
      permissions: strings(form, 'permissions'),
    });
  if (!parsed.success) return fromZod(parsed.error);
  const { accountId, email: userEmail, packageName, remove, permissions } = parsed.data;
  const grant = remove ? { packageName, appLevelPermissions: null } : { packageName, appLevelPermissions: permissions };
  return perform('google', accountId, remove ? 'Grant removed' : 'Grant saved', () => setPlayGrant(actor, accountId, userEmail, grant));
}
