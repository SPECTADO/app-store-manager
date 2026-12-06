'use client';

import { useActionState } from 'react';
import {
  invitePlayUserAction,
  removePlayUserAction,
  setPlayGrantAction,
  updatePlayUserAction,
} from '@/app/(app)/admin/accounts/[accountId]/users/actions';
import { Checkbox } from '@/components/ui/checkbox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Field } from '@/components/ui/field';
import { FormMessage } from '@/components/ui/form-message';
import { Input } from '@/components/ui/input';
import { idleResult } from '@/lib/actions/result';
import { PLAY_APP_PERMISSIONS, PLAY_DEVELOPER_PERMISSIONS, playUserRefusal } from '@/lib/domain/store-users';
import type { PlayPermissionEntry } from '@/lib/domain/store-users';
import type { PlayDeveloperUser, PlayGrant } from '@/lib/stores/google/types';

export interface PlayPackage {
  packageName: string;
  name: string;
}

/**
 * A checkbox group over a catalogue. Deprecated values are shown only when the user holds them (and can be
 * unticked, never newly ticked); values missing from the catalogue are shown raw and preserved.
 */
export function PermissionChecks({
  name,
  legend,
  catalogue,
  selected,
}: {
  name: string;
  legend: string;
  catalogue: readonly PlayPermissionEntry[];
  selected: readonly string[];
}) {
  const known = new Set(catalogue.map((c) => c.value));
  const entries = catalogue.filter((c) => !c.deprecated || selected.includes(c.value));
  const raw = selected.filter((v) => !known.has(v));
  return (
    <fieldset className="space-y-1">
      <legend className="text-sm font-medium text-gray-800">{legend}</legend>
      <div className="max-h-48 space-y-1 overflow-y-auto">
        {entries.map((c) => (
          <Checkbox
            key={c.value}
            name={name}
            value={c.value}
            className="flex"
            label={c.deprecated ? `${c.label} (deprecated)` : c.label}
            defaultChecked={selected.includes(c.value)}
          />
        ))}
        {raw.map((v) => (
          <Checkbox key={v} name={name} value={v} className="flex" label={<code className="text-xs">{v}</code>} defaultChecked />
        ))}
      </div>
    </fieldset>
  );
}

export function InvitePlayUserDialog({ accountId, packages }: { accountId: string; packages: PlayPackage[] }) {
  const [result, action, pending] = useActionState(invitePlayUserAction, idleResult);
  return (
    <div className="space-y-2">
      <ConfirmDialog
        action={action}
        triggerLabel="Invite user"
        triggerVariant="primary"
        title="Invite a developer-account user"
        confirmLabel="Send invitation"
        fields={{ accountId }}
        result={result}
        pending={pending}
      >
        <Field htmlFor="play-invite-email" label="Email" error={result.ok ? undefined : result.error.fieldErrors?.email}>
          <Input id="play-invite-email" name="email" type="email" required autoComplete="off" />
        </Field>
        <PermissionChecks name="permissions" legend="Account permissions" catalogue={PLAY_DEVELOPER_PERMISSIONS} selected={[]} />
        {packages.map((p) => (
          <div key={p.packageName}>
            <input type="hidden" name="grantPackage" value={p.packageName} />
            <PermissionChecks name={`grant:${p.packageName}`} legend={`App permissions: ${p.name}`} catalogue={PLAY_APP_PERMISSIONS} selected={[]} />
          </div>
        ))}
        <p className="text-xs text-gray-500">The user is created first, then one grant per app that has permissions ticked, in one audited step list.</p>
      </ConfirmDialog>
      <FormMessage result={result} />
    </div>
  );
}

export function EditPlayUserDialog({
  accountId,
  user,
  serviceAccountEmail,
}: {
  accountId: string;
  user: PlayDeveloperUser;
  serviceAccountEmail: string;
}) {
  const [result, action, pending] = useActionState(updatePlayUserAction, idleResult);
  const own = !user.partial && user.email.toLowerCase() === serviceAccountEmail.toLowerCase();
  return (
    <div className="space-y-1">
      <ConfirmDialog
        action={action}
        triggerLabel="Edit"
        triggerDisabled={user.partial}
        triggerTitle={user.partial ? 'This user cannot be managed through the API' : undefined}
        title={`Edit ${user.email}`}
        confirmLabel="Save"
        fields={{ accountId, email: user.email }}
        result={result}
        pending={pending}
      >
        <PermissionChecks name="permissions" legend="Account permissions" catalogue={PLAY_DEVELOPER_PERMISSIONS} selected={user.developerAccountPermissions} />
        {own ? (
          <p className="text-xs text-amber-800">This is the tool&apos;s own service account: removing Admin (all permissions) would lock the tool out and is refused.</p>
        ) : null}
      </ConfirmDialog>
      <FormMessage result={result} />
    </div>
  );
}

export function RemovePlayUserDialog({
  accountId,
  user,
  serviceAccountEmail,
}: {
  accountId: string;
  user: PlayDeveloperUser;
  serviceAccountEmail: string;
}) {
  const [result, action] = useActionState(removePlayUserAction, idleResult);
  const refusal = playUserRefusal(user, serviceAccountEmail, 'remove');
  return (
    <div className="space-y-1">
      <ConfirmDialog
        action={action}
        mode="c2"
        token={user.email}
        triggerLabel="Remove"
        triggerVariant="danger"
        triggerDisabled={refusal !== null}
        triggerTitle={refusal ?? undefined}
        title={`Remove ${user.email}`}
        confirmLabel="Remove user"
        confirmVariant="danger"
        fields={{ accountId, email: user.email }}
      >
        <p>The user loses access to the developer account and every app grant. This cannot be undone.</p>
      </ConfirmDialog>
      <FormMessage result={result} />
    </div>
  );
}

/** Create, change or delete the grant of one linked package (the form posts `remove=1` through the second dialog). */
export function GrantDialogs({
  accountId,
  user,
  pkg,
  grant,
  serviceAccountEmail,
}: {
  accountId: string;
  user: PlayDeveloperUser;
  pkg: PlayPackage;
  grant: PlayGrant | undefined;
  serviceAccountEmail: string;
}) {
  // two states: a failed save keeps its dialog open with the ticks, a removal reports next to the buttons
  const [saved, save, saving] = useActionState(setPlayGrantAction, idleResult);
  const [removed, remove] = useActionState(setPlayGrantAction, idleResult);
  const refusal = playUserRefusal(user, serviceAccountEmail, 'grant');
  const fields = { accountId, email: user.email, packageName: pkg.packageName };
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap gap-1">
        <ConfirmDialog
          action={save}
          result={saved}
          pending={saving}
          triggerLabel={grant ? 'Edit grant' : 'Add grant'}
          triggerDisabled={refusal !== null}
          triggerTitle={refusal ?? undefined}
          title={`${pkg.name} · ${user.email}`}
          confirmLabel="Save grant"
          fields={fields}
        >
          <PermissionChecks name="permissions" legend="App permissions" catalogue={PLAY_APP_PERMISSIONS} selected={grant?.appLevelPermissions ?? []} />
        </ConfirmDialog>
        {grant ? (
          <ConfirmDialog
            action={remove}
            triggerLabel="Remove grant"
            triggerVariant="danger"
            triggerDisabled={refusal !== null}
            triggerTitle={refusal ?? undefined}
            title={`Remove the ${pkg.name} grant of ${user.email}`}
            confirmLabel="Remove grant"
            confirmVariant="danger"
            fields={{ ...fields, remove: '1' }}
          >
            <p>The user keeps the account permissions but loses the app-level permissions for {pkg.name}.</p>
          </ConfirmDialog>
        ) : null}
      </div>
      <FormMessage result={saved} />
      <FormMessage result={removed} />
    </div>
  );
}
