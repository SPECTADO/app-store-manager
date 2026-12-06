import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AppleBuilds } from '@/components/builds/apple-builds';
import { AppSyncAge } from '@/components/product/sync-status';
import { Alert } from '@/components/ui/alert';
import { EmptyState } from '@/components/ui/empty-state';
import { currentTime } from '@/components/ui/relative-time';
import { fromStoreError } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import { getAppleBuilds } from '@/lib/services/builds';
import { getProductView } from '@/lib/services/queries';
import { expireBuildsAction } from './actions';

export const dynamic = 'force-dynamic';

export default async function AppleBuildsPage({ params }: { params: Promise<{ productId: string }> }) {
  const actor = await requireUser();
  const { productId } = await params;
  const product = getProductView(productId);
  if (!product) notFound();
  const view = product.apple;
  const now = currentTime();

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="text-xl font-semibold">
        <Link href={`/products/${product.id}`} className="text-gray-500 hover:underline">
          {product.name}
        </Link>{' '}
        / Builds (App Store Connect)
      </h1>
      {view ? <AppSyncAge view={view} now={now} /> : null}
    </div>
  );
  if (!view) {
    return (
      <div className="space-y-4">
        {header}
        <EmptyState title="No Apple app linked to this product" />
      </div>
    );
  }

  let list: Awaited<ReturnType<typeof getAppleBuilds>> | null = null;
  let error: string | null = null;
  try {
    list = await getAppleBuilds(view.app.id);
  } catch (e) {
    const r = fromStoreError(e);
    error = r.ok ? 'Could not read the builds' : r.error.message;
  }

  return (
    <div className="space-y-4">
      {header}
      {error ? <Alert tone="danger">{error}</Alert> : null}
      {list && list.rows.length === 0 ? <EmptyState title="No builds uploaded yet" /> : null}
      {list && list.rows.length > 0 ? (
        <AppleBuilds
          storeAppId={view.app.id}
          rows={list.rows}
          canExpire={actor.role === 'admin'}
          truncated={list.truncated}
          now={now}
          action={expireBuildsAction}
        />
      ) : null}
    </div>
  );
}
