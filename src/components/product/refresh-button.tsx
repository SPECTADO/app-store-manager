'use client';

import { RefreshCw } from 'lucide-react';
import { useActionState } from 'react';
import { refreshAppAction } from '@/app/(app)/products/[productId]/actions';
import { FormMessage } from '@/components/ui/form-message';
import { SubmitButton } from '@/components/ui/submit-button';
import { idleResult } from '@/lib/actions/result';

/** "Refresh now" (throttled to 30 s server-side). */
export function RefreshButton({ storeAppId }: { storeAppId: string }) {
  const [result, dispatch] = useActionState(refreshAppAction, idleResult);
  return (
    <form action={dispatch} className="flex flex-col items-end gap-1">
      <input type="hidden" name="storeAppId" value={storeAppId} />
      <SubmitButton variant="secondary" size="sm" pendingLabel="Refreshing…">
        <RefreshCw className="size-3.5" aria-hidden />
        Refresh now
      </SubmitButton>
      <FormMessage result={result} />
    </form>
  );
}
