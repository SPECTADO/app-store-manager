import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ChannelList } from '@/components/channels/apple/channel-list';
import { AppSyncAge } from '@/components/product/sync-status';
import { NoAppLinked } from '@/components/release/release-shell';
import { EmptyState } from '@/components/ui/empty-state';
import { currentTime } from '@/components/ui/relative-time';
import { requireUser } from '@/lib/auth/guards';
import { getProductView } from '@/lib/services/queries';
import { getAppleChannelList } from '@/lib/services/testflight';

export const dynamic = 'force-dynamic';

/** Channels, Apple: production and the TestFlight groups of the last snapshot (no store call). */
export default async function AppleChannelsPage({ params }: { params: Promise<{ productId: string }> }) {
  await requireUser();
  const { productId } = await params;
  const product = getProductView(productId);
  if (!product) notFound();
  const view = product.apple;
  const list = view ? getAppleChannelList(view.app.id) : null;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">Channels · Apple</h1>
        {view ? <AppSyncAge view={view} now={currentTime()} /> : null}
      </div>
      {!view ? (
        <NoAppLinked store="Apple" productId={product.id} />
      ) : !list?.synced ? (
        <EmptyState title="Waiting for the first sync">Use Refresh now on the product page.</EmptyState>
      ) : list.rows.length === 0 ? (
        <EmptyState title="No channels yet">
          The last sync has no channel rows. Use Refresh now on the{' '}
          <Link href={`/products/${product.id}`} className="text-blue-700 underline">
            product page
          </Link>
          .
        </EmptyState>
      ) : (
        <ChannelList productId={product.id} rows={list.rows} />
      )}
    </div>
  );
}
