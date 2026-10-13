import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { EmptyState } from '@/components/ui/empty-state';
import { FormMessage } from '@/components/ui/form-message';
import type { ActionResult } from '@/lib/actions/result';

/** Page frame shared by both release wizards: back link, title, and the wizard or an explanation. */
export function ReleaseShell({
  productId,
  productName,
  storeLabel,
  children,
}: {
  productId: string;
  productName: string;
  storeLabel: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <Link href={`/products/${productId}`} className="inline-flex items-center gap-1 text-sm text-blue-700 hover:underline">
          <ArrowLeft className="size-3.5" aria-hidden />
          {productName}
        </Link>
        <h1 className="text-xl font-semibold">{storeLabel} release</h1>
      </div>
      {children}
    </div>
  );
}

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
