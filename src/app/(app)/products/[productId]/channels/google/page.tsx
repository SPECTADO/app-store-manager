import Link from 'next/link';
import { notFound } from 'next/navigation';
import { TracksTable } from '@/components/play/tracks-table';
import { AppSyncAge } from '@/components/product/sync-status';
import { EmptyState } from '@/components/ui/empty-state';
import { currentTime } from '@/components/ui/relative-time';
import { requireUser } from '@/lib/auth/guards';
import { getPlayChannelList } from '@/lib/services/play-tracks';
import { getProductView } from '@/lib/services/queries';

export const dynamic = 'force-dynamic';

/** Google Play channels of a product (design v2-rework §4.6): the testing channels of the last snapshot. */
export default async function PlayChannelsPage({ params }: { params: Promise<{ productId: string }> }) {
  await requireUser();
  const { productId } = await params;
  const product = getProductView(productId);
  if (!product) notFound();
  const view = product.google;
  const header = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="text-xl font-semibold">
        <Link href={`/products/${product.id}`} className="text-gray-500 hover:underline">
          {product.name}
        </Link>{' '}
        / Google Play channels
      </h1>
      {view ? <AppSyncAge view={view} now={currentTime()} /> : null}
    </div>
  );
  if (!view) {
    return (
      <div className="space-y-4">
        {header}
        <EmptyState title="No Google Play app linked to this product" />
      </div>
    );
  }
  const list = getPlayChannelList(view.app.id);
  if (!view.snapshot?.data) {
    return (
      <div className="space-y-4">
        {header}
        <EmptyState title="Waiting for the first sync">Use Refresh now on the product page.</EmptyState>
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {header}
      {list.channels.length === 0 ? (
        <EmptyState title="No testing channels yet">They appear after the next sync.</EmptyState>
      ) : (
        <TracksTable productId={product.id} view={list} />
      )}
    </div>
  );
}
