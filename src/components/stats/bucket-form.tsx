'use client';

import { useActionState } from 'react';
import { setBucketIdAction } from '@/app/(app)/admin/accounts/actions';
import { Field } from '@/components/ui/field';
import { FormMessage } from '@/components/ui/form-message';
import { Input } from '@/components/ui/input';
import { SubmitButton } from '@/components/ui/submit-button';
import { idleResult } from '@/lib/actions/result';
import { BUCKET_HELP } from '@/lib/domain/stats/labels';

/** Edit the Play reporting bucket id of a Google account (admin; empty clears). */
export function BucketForm({ accountId, gcsBucketId }: { accountId: string; gcsBucketId: string | null }) {
  const [result, dispatch] = useActionState(setBucketIdAction, idleResult);
  const errors = result.ok ? {} : (result.error.fieldErrors ?? {});
  return (
    <form action={dispatch} className="max-w-xl space-y-2">
      <input type="hidden" name="accountId" value={accountId} />
      <Field htmlFor="bucket-id" label="Cloud Storage bucket id" error={errors.gcsBucketId} hint={BUCKET_HELP}>
        <Input
          id="bucket-id"
          name="gcsBucketId"
          defaultValue={gcsBucketId ?? ''}
          placeholder="pubsite_prod_rev_0123456789"
          autoComplete="off"
          spellCheck={false}
          className="font-mono text-xs"
        />
      </Field>
      <div>
        <SubmitButton variant="secondary" size="sm" pendingLabel="Saving…">
          Save bucket id
        </SubmitButton>
      </div>
      <FormMessage result={result} />
    </form>
  );
}
