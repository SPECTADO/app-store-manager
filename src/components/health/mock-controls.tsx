'use client';

import { useActionState } from 'react';
import { mockAdvanceReviewAction } from '@/app/(app)/health/actions';
import { Button } from '@/components/ui/button';
import { FormMessage } from '@/components/ui/form-message';
import { idleResult } from '@/lib/actions/result';

/** Mock mode only (the page never renders it in live mode): advance or reject the next simulated review step. */
export function MockControls({ storeAppId }: { storeAppId: string }) {
  const [result, formAction, pending] = useActionState(mockAdvanceReviewAction, idleResult);
  return (
    <form action={formAction} className="space-y-1">
      <input type="hidden" name="storeAppId" value={storeAppId} />
      <div className="flex gap-1">
        <Button type="submit" size="sm" disabled={pending} name="outcome" value="">
          Advance review now
        </Button>
        <Button type="submit" size="sm" variant="danger" disabled={pending} name="outcome" value="reject">
          Reject review
        </Button>
      </div>
      <FormMessage result={result} />
    </form>
  );
}
