'use client';

import { useActionState } from 'react';
import { setDeveloperIdAction } from '@/app/(app)/admin/accounts/actions';
import { Field } from '@/components/ui/field';
import { FormMessage } from '@/components/ui/form-message';
import { Input } from '@/components/ui/input';
import { SubmitButton } from '@/components/ui/submit-button';
import { idleResult } from '@/lib/actions/result';

export const DEVELOPER_ID_HELP =
  'Needed only for store-account user management: the number after /developers/ in any Play Console URL.';

/** Edit the Play Developer ID of a Google account (admin; empty clears). Not a secret. */
export function DeveloperIdForm({ accountId, developerId }: { accountId: string; developerId: string | null }) {
  const [result, dispatch] = useActionState(setDeveloperIdAction, idleResult);
  const errors = result.ok ? {} : (result.error.fieldErrors ?? {});
  return (
    <form action={dispatch} className="max-w-xl space-y-2">
      <input type="hidden" name="accountId" value={accountId} />
      <Field htmlFor="developer-id" label="Developer ID" error={errors.developerId} hint={DEVELOPER_ID_HELP}>
        <Input
          id="developer-id"
          name="developerId"
          defaultValue={developerId ?? ''}
          placeholder="1234567890123456789"
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          className="font-mono text-xs"
        />
      </Field>
      <div>
        <SubmitButton variant="secondary" size="sm" pendingLabel="Saving…">
          Save Developer ID
        </SubmitButton>
      </div>
      <FormMessage result={result} />
    </form>
  );
}
