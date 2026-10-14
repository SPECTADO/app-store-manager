'use client';

import { useActionState } from 'react';
import { backupNowAction, testTargetAction } from '@/app/(app)/admin/backup/actions';
import { FormMessage } from '@/components/ui/form-message';
import { SubmitButton } from '@/components/ui/submit-button';
import { idleResult } from '@/lib/actions/result';

/** "Test connection" and "Back up to S3 now". */
export function S3Buttons({ disabled }: { disabled: boolean }) {
  const [test, dispatchTest] = useActionState(testTargetAction, idleResult);
  const [now, dispatchNow] = useActionState(backupNowAction, idleResult);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <form action={dispatchTest}>
          <SubmitButton variant="secondary" size="sm" disabled={disabled} pendingLabel="Testing…">
            Test connection
          </SubmitButton>
        </form>
        <form action={dispatchNow}>
          <SubmitButton variant="secondary" size="sm" disabled={disabled} pendingLabel="Uploading…">
            Back up to S3 now
          </SubmitButton>
        </form>
      </div>
      <FormMessage result={test} />
      <FormMessage result={now} />
    </div>
  );
}
