'use client';

import { type ReactNode, useActionState, useState } from 'react';
import {
  cancelAppleInvitationAction,
  inviteAppleUserAction,
  removeAppleUserAction,
  updateAppleUserAction,
} from '@/app/(app)/admin/accounts/[accountId]/users/actions';
import { Checkbox } from '@/components/ui/checkbox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Field } from '@/components/ui/field';
import { FormMessage } from '@/components/ui/form-message';
import { Input } from '@/components/ui/input';
import { idleResult } from '@/lib/actions/result';
import { APPLE_ASSIGNABLE_ROLES, APPLE_LIMITABLE_ROLES, APPLE_ROLE_LABELS } from '@/lib/domain/store-users';
import type { AppleAppSummary, AppleTeamUser } from '@/lib/stores/apple/types';

export const INDIVIDUAL_KEY_WARNING = 'If the API key is an individual key of this user, the tool loses access.';

function RoleChecks({ selected }: { selected: readonly string[] }) {
  // Roles the tool cannot assign (ACCOUNT_HOLDER) stay visible and preserved by the server's refusal, not offered.
  const extra = selected.filter((r) => !APPLE_ASSIGNABLE_ROLES.includes(r as never));
  return (
    <fieldset className="space-y-1">
      <legend className="text-sm font-medium text-gray-800">Roles</legend>
      <div className="grid gap-1 sm:grid-cols-2">
        {APPLE_ASSIGNABLE_ROLES.map((r) => (
          <Checkbox key={r} name="roles" value={r} label={APPLE_ROLE_LABELS[r]} defaultChecked={selected.includes(r)} />
        ))}
      </div>
      {extra.length > 0 ? <p className="text-xs text-gray-500">Not editable: {extra.join(', ')}</p> : null}
      <p className="text-xs text-gray-500">
        Limiting app access works only for {APPLE_LIMITABLE_ROLES.map((r) => APPLE_ROLE_LABELS[r]).join(', ')}.
      </p>
    </fieldset>
  );
}

/** "All apps" switch, provisioning, and the app checklist (enabled only when "All apps" is off). */
function AccessFields({
  apps,
  initial,
  partial,
}: {
  apps: AppleAppSummary[];
  initial: { allAppsVisible: boolean; provisioningAllowed: boolean; visibleAppIds: string[] };
  partial?: boolean;
}) {
  const [all, setAll] = useState(initial.allAppsVisible);
  const [changed, setChanged] = useState(false);
  return (
    <div className="space-y-2">
      <Checkbox name="allAppsVisible" label="All apps" checked={all} onChange={(e) => { setAll(e.target.checked); setChanged(true); }} />
      <Checkbox name="provisioningAllowed" label="Provisioning access" defaultChecked={initial.provisioningAllowed} />
      <input type="hidden" name="appsChanged" value={changed ? '1' : '0'} />
      <fieldset className="space-y-1" disabled={all}>
        <legend className="text-sm font-medium text-gray-800">Visible apps</legend>
        {partial ? <p className="text-xs text-amber-800">More than 50 apps: the list below is partial. Apps past the first 50 are kept unless you untick one shown here.</p> : null}
        <div className="max-h-40 space-y-1 overflow-y-auto">
          {apps.map((a) => (
            <Checkbox
              key={a.id}
              name="visibleAppIds"
              value={a.id}
              label={a.name}
              defaultChecked={initial.visibleAppIds.includes(a.id)}
              onChange={() => setChanged(true)}
              className="flex"
            />
          ))}
        </div>
      </fieldset>
    </div>
  );
}

function Outcome({ result }: { result: Parameters<typeof FormMessage>[0]['result'] }) {
  return <FormMessage result={result} />;
}

export function InviteAppleUserDialog({ accountId, apps }: { accountId: string; apps: AppleAppSummary[] }) {
  const [result, action, pending] = useActionState(inviteAppleUserAction, idleResult);
  return (
    <div className="space-y-2">
      <ConfirmDialog
        action={action}
        triggerLabel="Invite user"
        triggerVariant="primary"
        title="Invite a team member"
        confirmLabel="Send invitation"
        fields={{ accountId }}
        result={result}
        pending={pending}
      >
        <Field htmlFor="invite-email" label="Email" error={result.ok ? undefined : result.error.fieldErrors?.email}>
          <Input id="invite-email" name="email" type="email" required autoComplete="off" />
        </Field>
        <div className="grid gap-2 sm:grid-cols-2">
          <Field htmlFor="invite-first" label="First name">
            <Input id="invite-first" name="firstName" required autoComplete="off" />
          </Field>
          <Field htmlFor="invite-last" label="Last name">
            <Input id="invite-last" name="lastName" required autoComplete="off" />
          </Field>
        </div>
        <RoleChecks selected={['DEVELOPER']} />
        <AccessFields apps={apps} initial={{ allAppsVisible: true, provisioningAllowed: false, visibleAppIds: [] }} />
      </ConfirmDialog>
      <Outcome result={result} />
    </div>
  );
}

export function EditAppleUserDialog({ accountId, user, apps }: { accountId: string; user: AppleTeamUser; apps: AppleAppSummary[] }) {
  const [result, action, pending] = useActionState(updateAppleUserAction, idleResult);
  const locked = user.roles.includes('ACCOUNT_HOLDER');
  return (
    <div className="space-y-1">
      <ConfirmDialog
        action={action}
        triggerLabel="Edit"
        triggerDisabled={locked}
        triggerTitle={locked ? 'The Account Holder is managed by Apple' : undefined}
        title={`Edit ${user.username}`}
        confirmLabel="Save"
        fields={{ accountId, userId: user.id }}
        result={result}
        pending={pending}
      >
        <RoleChecks selected={user.roles} />
        <AccessFields
          apps={apps}
          partial={user.visibleAppsTruncated}
          initial={{
            allAppsVisible: user.allAppsVisible,
            provisioningAllowed: user.provisioningAllowed,
            visibleAppIds: user.visibleApps.map((a) => a.id),
          }}
        />
        <p className="text-xs text-amber-800">{INDIVIDUAL_KEY_WARNING}</p>
      </ConfirmDialog>
      <Outcome result={result} />
    </div>
  );
}

export function RemoveAppleUserDialog({ accountId, user }: { accountId: string; user: AppleTeamUser }) {
  const [result, action] = useActionState(removeAppleUserAction, idleResult);
  const locked = user.roles.includes('ACCOUNT_HOLDER');
  return (
    <div className="space-y-1">
      <ConfirmDialog
        action={action}
        mode="c2"
        token={user.username}
        triggerLabel="Remove"
        triggerVariant="danger"
        triggerDisabled={locked}
        triggerTitle={locked ? 'The Account Holder is managed by Apple' : undefined}
        title={`Remove ${user.username}`}
        confirmLabel="Remove user"
        confirmVariant="danger"
        fields={{ accountId, userId: user.id }}
      >
        <p>The user loses access to the whole team in App Store Connect. This cannot be undone.</p>
        <p className="text-amber-800">{INDIVIDUAL_KEY_WARNING}</p>
      </ConfirmDialog>
      <Outcome result={result} />
    </div>
  );
}

export function CancelInvitationDialog({ accountId, invitationId, email }: { accountId: string; invitationId: string; email: string }): ReactNode {
  const [result, action] = useActionState(cancelAppleInvitationAction, idleResult);
  return (
    <div className="space-y-1">
      <ConfirmDialog
        action={action}
        triggerLabel="Cancel invitation"
        triggerVariant="danger"
        title={`Cancel the invitation of ${email}`}
        confirmLabel="Cancel invitation"
        confirmVariant="danger"
        fields={{ accountId, invitationId }}
      >
        <p>The invitation link stops working.</p>
      </ConfirmDialog>
      <Outcome result={result} />
    </div>
  );
}
