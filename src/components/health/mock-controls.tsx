'use client';

import { useActionState } from 'react';
import { mockAdvanceReviewAction, mockSetUserManagementAction } from '@/app/(app)/health/actions';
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

function UserManagementRow({ store }: { store: 'apple' | 'google' }) {
  const [result, formAction, pending] = useActionState(mockSetUserManagementAction, idleResult);
  return (
    <form action={formAction} className="space-y-1">
      <input type="hidden" name="store" value={store} />
      <div className="flex items-center gap-1">
        <span className="w-16 text-sm capitalize">{store}</span>
        <Button type="submit" size="sm" disabled={pending} name="enabled" value="true">
          Allow
        </Button>
        <Button type="submit" size="sm" variant="secondary" disabled={pending} name="enabled" value="false">
          Forbid (needs setup)
        </Button>
      </div>
      <FormMessage result={result} />
    </form>
  );
}

/**
 * Mock mode, admin only: let or forbid store-user management of the mock Apple team / Play developer account, to
 * walk the setup hint and the ready view of the store-user pages.
 */
export function MockUserManagementControls() {
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium">Mock store-user management</p>
      <UserManagementRow store="apple" />
      <UserManagementRow store="google" />
    </div>
  );
}
