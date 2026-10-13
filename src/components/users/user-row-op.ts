import {
  changeRoleAction,
  disableUserAction,
  enableUserAction,
  reissueInviteAction,
  revokeSessionsAction,
} from '@/app/(app)/admin/users/actions';
import { errorResult } from '@/lib/actions/result';
import type { UserActionResult } from '@/lib/services/users';

/** The per-user admin actions on one row of /admin/users, keyed by the hidden `op` field each dialog posts. */
export const userRowOps = {
  reissue: reissueInviteAction,
  role: changeRoleAction,
  disable: disableUserAction,
  enable: enableUserAction,
  revoke: revokeSessionsAction,
} as const;

export type UserRowOp = keyof typeof userRowOps;

function isUserRowOp(op: unknown): op is UserRowOp {
  return typeof op === 'string' && Object.hasOwn(userRowOps, op);
}

/**
 * The single `useActionState` reducer for a user row. All row actions share one state, so the row always shows
 * the outcome of the most recently submitted action (React runs queued dispatches in order), never a stale earlier
 * one. The server action re-validates everything itself; an unknown `op` is refused here without a request.
 */
export async function runUserRowOp(prev: UserActionResult, formData: FormData): Promise<UserActionResult> {
  const op = formData.get('op');
  if (!isUserRowOp(op)) return errorResult('validation', 'Unknown action');
  return userRowOps[op](prev, formData);
}
