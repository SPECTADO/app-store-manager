'use client';

import { useActionState } from 'react';
import {
  deleteAccountAction,
  renameAccountAction,
  replaceSecretAction,
  testConnectionAction,
} from '@/app/(app)/admin/accounts/actions';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Field } from '@/components/ui/field';
import { FormMessage } from '@/components/ui/form-message';
import { Input } from '@/components/ui/input';
import { SubmitButton } from '@/components/ui/submit-button';
import { idleResult } from '@/lib/actions/result';
import { APPLE_REPLACE_KEY_NOTE } from '@/lib/domain/stats/labels';
import { AppleSecretFields, GoogleSecretField } from './secret-fields';

export interface AccountActionsProps {
  accountId: string;
  store: 'apple' | 'google';
  label: string;
  keyIdentity: string;
  linkedAppCount: number;
}

export function AccountActions({ accountId, store, label, keyIdentity, linkedAppCount }: AccountActionsProps) {
  const [rename, renameAction] = useActionState(renameAccountAction, idleResult);
  const [test, testAction] = useActionState(testConnectionAction, idleResult);
  const [replace, replaceAction] = useActionState(replaceSecretAction, idleResult);
  const [del, deleteAction] = useActionState(deleteAccountAction, idleResult);
  const replaceErrors = replace.ok ? {} : (replace.error.fieldErrors ?? {});

  return (
    <Card>
      <CardHeader title="Manage" />
      <CardBody className="space-y-4">
        <form action={renameAction} className="flex max-w-xl items-end gap-2">
          <input type="hidden" name="accountId" value={accountId} />
          <Field htmlFor="rename-label" label="Label" className="flex-1" error={rename.ok ? undefined : rename.error.fieldErrors?.label}>
            <Input id="rename-label" name="label" defaultValue={label} required maxLength={100} />
          </Field>
          <SubmitButton variant="secondary" pendingLabel="Saving…">
            Rename
          </SubmitButton>
        </form>
        <FormMessage result={rename} />

        <form action={testAction} className="flex items-center gap-2">
          <input type="hidden" name="accountId" value={accountId} />
          <SubmitButton variant="secondary" pendingLabel="Testing…">
            Test connection
          </SubmitButton>
        </form>
        <FormMessage result={test} />

        <div className="flex flex-wrap gap-2">
          <ConfirmDialog
            action={replaceAction}
            triggerLabel="Replace secret"
            title="Replace the secret"
            confirmLabel="Test and replace"
            fields={{ accountId }}
          >
            <p>
              {store === 'apple'
                ? `${APPLE_REPLACE_KEY_NOTE}. `
                : 'The new JSON must be for the same service account ('}
              {store === 'google' ? <code className="font-mono text-xs">{keyIdentity}</code> : null}
              {store === 'google' ? '). ' : ''}
              The connection is tested before anything is stored.
            </p>
            {store === 'apple' ? (
              <AppleSecretFields errors={replaceErrors} idPrefix="replace" initialKeyId={keyIdentity} />
            ) : (
              <GoogleSecretField errors={replaceErrors} idPrefix="replace" />
            )}
          </ConfirmDialog>
          <ConfirmDialog
            action={deleteAction}
            triggerLabel="Delete account"
            title={`Delete ${label}`}
            confirmLabel="Delete"
            confirmVariant="danger"
            mode="c2"
            token={label}
            fields={{ accountId }}
            triggerDisabled={linkedAppCount > 0}
            triggerTitle={linkedAppCount > 0 ? 'Unlink its apps first' : undefined}
          >
            <p>Removes the account and its encrypted secret. The audit log keeps its entries.</p>
          </ConfirmDialog>
        </div>
        <FormMessage result={replace} />
        <FormMessage result={del} />
      </CardBody>
    </Card>
  );
}
