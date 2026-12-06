import Link from 'next/link';
import { notFound } from 'next/navigation';
import { GoogleBuilds } from '@/components/builds/google-builds';
import { AppSyncAge } from '@/components/product/sync-status';
import { Alert } from '@/components/ui/alert';
import { EmptyState } from '@/components/ui/empty-state';
import { currentTime } from '@/components/ui/relative-time';
import { fromStoreError } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import { getPlayBuilds } from '@/lib/services/builds';
import { getProductView } from '@/lib/services/queries';

export const dynamic = 'force-dynamic';

export default async function GoogleBuildsPage({ params }: { params: Promise<{ productId: string }> }) {
  await requireUser();
  const { productId } = await params;
  const product = getProductView(productId);
  if (!product) notFound();
  const view = product.google;
  const now = currentTime();

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="text-xl font-semibold">
        <Link href={`/products/${product.id}`} className="text-gray-500 hover:underline">
          {product.name}
        </Link>{' '}
        / Builds (Google Play)
      </h1>
      {view ? <AppSyncAge view={view} now={now} /> : null}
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

  let rows: Awaited<ReturnType<typeof getPlayBuilds>> | null = null;
  let error: string | null = null;
  try {
    rows = await getPlayBuilds(view.app.id);
  } catch (e) {
    const r = fromStoreError(e);
    error = r.ok ? 'Could not read the builds' : r.error.message;
  }

  return (
    <div className="space-y-4">
      {header}
      {error ? <Alert tone="danger">{error}</Alert> : null}
      {rows && rows.length === 0 ? <EmptyState title="No builds uploaded yet" /> : null}
      {rows && rows.length > 0 ? <GoogleBuilds rows={rows} /> : null}
    </div>
  );
}
