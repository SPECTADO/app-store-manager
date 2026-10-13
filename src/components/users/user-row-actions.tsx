'use client';

import { useActionState } from 'react';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormMessage } from '@/components/ui/form-message';
import type { Role, UserStatus } from '@/lib/domain/types';
import type { UserActionResult } from '@/lib/services/users';
import { InviteLink } from './invite-link';
import { runUserRowOp } from './user-row-op';

const initial: UserActionResult = { ok: true, message: '' };

export interface UserRowActionsProps {
  userId: string;
  email: string;
  role: Role;
  status: UserStatus;
  isSelf: boolean;
}

/**
 * C1 confirmations for the per-user admin actions. The server enforces every self / last-admin rule again.
 * One action state for the whole row: the message (and a reissued invite link) is always the outcome of the most
 * recently submitted action, so e.g. "User disabled" never outlives a later Enable or a later refusal.
 */
export function UserRowActions({ userId, email, role, status, isSelf }: UserRowActionsProps) {
  const [result, rowAction] = useActionState(runUserRowOp, initial);
  const newRole: Role = role === 'admin' ? 'member' : 'admin';
  const selfTitle = isSelf ? 'Not available for your own account' : undefined;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1.5">
        <ConfirmDialog
          action={rowAction}
          triggerLabel="Reissue invite"
          title={`Reissue invite for ${email}`}
          confirmLabel="Reissue"
          fields={{ op: 'reissue', userId }}
          triggerDisabled={isSelf || status === 'disabled'}
          triggerTitle={selfTitle}
        >
          <p>Creates a new invite link (the old one stops working) and signs the user out everywhere. Use this to reset a password.</p>
        </ConfirmDialog>
        <ConfirmDialog
          action={rowAction}
          triggerLabel={`Make ${newRole}`}
          title={`Change role of ${email}`}
          confirmLabel={`Make ${newRole}`}
          fields={{ op: 'role', userId, role: newRole }}
          triggerDisabled={isSelf}
          triggerTitle={selfTitle}
        >
          <p>
            Changes the role from {role} to {newRole} and revokes the user&apos;s sessions.
          </p>
        </ConfirmDialog>
        {status === 'disabled' ? (
          <ConfirmDialog action={rowAction} triggerLabel="Enable" title={`Enable ${email}`} confirmLabel="Enable" fields={{ op: 'enable', userId }}>
            <p>The user can sign in again (or needs a new invite if they never set a password).</p>
          </ConfirmDialog>
        ) : (
          <ConfirmDialog
            action={rowAction}
            triggerLabel="Disable"
            title={`Disable ${email}`}
            confirmLabel="Disable"
            confirmVariant="danger"
            fields={{ op: 'disable', userId }}
            triggerDisabled={isSelf}
            triggerTitle={selfTitle}
          >
            <p>The user is signed out everywhere and cannot sign in until enabled.</p>
          </ConfirmDialog>
        )}
        <ConfirmDialog
          action={rowAction}
          triggerLabel="Revoke sessions"
          title={`Revoke sessions of ${email}`}
          confirmLabel="Revoke"
          fields={{ op: 'revoke', userId }}
          triggerDisabled={isSelf}
          triggerTitle={selfTitle}
        >
          <p>Signs the user out everywhere. They can sign in again with their password.</p>
        </ConfirmDialog>
      </div>
      <FormMessage result={result} />
      {result.ok && result.inviteUrl ? <InviteLink url={result.inviteUrl} expiresAt={result.expiresAt} /> : null}
    </div>
  );
}
