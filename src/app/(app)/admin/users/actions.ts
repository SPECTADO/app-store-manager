'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { errorResult, fromStoreError, fromZod, okResult } from '@/lib/actions/result';
import { requireAdmin } from '@/lib/auth/guards';
import {
  type UserActionResult,
  changeRole,
  disableUser,
  enableUser,
  inviteUser,
  reissueInvite,
  revokeSessions,
} from '@/lib/services/users';

const role = z.enum(['admin', 'member']);
const userId = z.object({ userId: z.string().min(1).max(100) });

const inviteSchema = z.object({
  email: z.string().trim().max(320).pipe(z.email('Enter a valid email address')),
  name: z.string().trim().max(200),
  role,
});

function done(message: string, extra: { inviteUrl?: string; expiresAt?: number } = {}): UserActionResult {
  revalidatePath('/admin/users');
  return { ...okResult(message), ...extra };
}

export async function inviteUserAction(_prev: UserActionResult, formData: FormData): Promise<UserActionResult> {
  const actor = await requireAdmin();
  const parsed = inviteSchema.safeParse({
    email: formData.get('email'),
    name: formData.get('name') ?? '',
    role: formData.get('role'),
  });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    const r = await inviteUser(actor, parsed.data);
    return done(`Invite created for ${parsed.data.email}. Copy the link now: it is shown only once`, r);
  } catch (e) {
    return fromStoreError(e);
  }
}

export async function reissueInviteAction(_prev: UserActionResult, formData: FormData): Promise<UserActionResult> {
  const actor = await requireAdmin();
  const parsed = userId.safeParse({ userId: formData.get('userId') });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    const r = await reissueInvite(actor, parsed.data.userId);
    return done('New invite issued; old links and sessions are revoked. Copy the link now: it is shown only once', r);
  } catch (e) {
    return fromStoreError(e);
  }
}

export async function changeRoleAction(_prev: UserActionResult, formData: FormData): Promise<UserActionResult> {
  const actor = await requireAdmin();
  const parsed = userId.extend({ role }).safeParse({ userId: formData.get('userId'), role: formData.get('role') });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await changeRole(actor, parsed.data.userId, parsed.data.role);
    return done(`Role changed to ${parsed.data.role}; the user's sessions were revoked`);
  } catch (e) {
    return fromStoreError(e);
  }
}

export async function disableUserAction(_prev: UserActionResult, formData: FormData): Promise<UserActionResult> {
  const actor = await requireAdmin();
  const parsed = userId.safeParse({ userId: formData.get('userId') });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await disableUser(actor, parsed.data.userId);
    return done('User disabled and signed out');
  } catch (e) {
    return fromStoreError(e);
  }
}

export async function enableUserAction(_prev: UserActionResult, formData: FormData): Promise<UserActionResult> {
  const actor = await requireAdmin();
  const parsed = userId.safeParse({ userId: formData.get('userId') });
  if (!parsed.success) return fromZod(parsed.error);
  try {
    await enableUser(actor, parsed.data.userId);
    return done('User enabled');
  } catch (e) {
    return fromStoreError(e);
  }
}

export async function revokeSessionsAction(_prev: UserActionResult, formData: FormData): Promise<UserActionResult> {
  const actor = await requireAdmin();
  const parsed = userId.safeParse({ userId: formData.get('userId') });
  if (!parsed.success) return errorResult('validation', 'Invalid request');
  try {
    const n = await revokeSessions(actor, parsed.data.userId);
    return done(`Revoked ${n} session${n === 1 ? '' : 's'}`);
  } catch (e) {
    return fromStoreError(e);
  }
}
