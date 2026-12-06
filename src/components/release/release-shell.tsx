import Link from 'next/link';
import { EmptyState } from '@/components/ui/empty-state';
import { FormMessage } from '@/components/ui/form-message';
import type { ActionResult } from '@/lib/actions/result';

export function NoAppLinked({ store, productId }: { store: string; productId: string }) {
  return (
    <EmptyState title={`No ${store} app linked`}>
      Link one in{' '}
      <Link href={`/products/${productId}/settings`} className="text-blue-700 underline">
        product settings
      </Link>{' '}
      (admin).
    </EmptyState>
  );
}

/** The wizard needs a fresh store read; when it fails the store's message is shown verbatim. */
export function ReleaseLoadError({ result, consoleUrl, consoleLabel }: { result: ActionResult; consoleUrl: string; consoleLabel: string }) {
  return (
    <div className="space-y-3">
      <p className="text-sm text-gray-700">The release state could not be read from the store, so no action is offered.</p>
      <FormMessage result={result} />
      <a href={consoleUrl} target="_blank" rel="noreferrer" className="text-sm text-blue-700 underline">
        {consoleLabel}
      </a>
    </div>
  );
}
