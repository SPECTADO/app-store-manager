import { notFound } from 'next/navigation';
import { StorePane } from '@/components/product/store-pane';
import { EmptyState } from '@/components/ui/empty-state';
import { currentTime } from '@/components/ui/relative-time';
import Link from 'next/link';
import { requireUser } from '@/lib/auth/guards';
import { getProductView } from '@/lib/services/queries';

export const dynamic = 'force-dynamic';

export default async function ProductPage({ params }: { params: Promise<{ productId: string }> }) {
  const actor = await requireUser();
  const { productId } = await params;
  const product = getProductView(productId);
  if (!product) notFound();
  const now = currentTime();
  const panes = [product.apple, product.google].filter((v) => v !== null);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">{product.name}</h1>
        {actor.role === 'admin' ? (
          <Link href={`/products/${product.id}/settings`} className="text-sm text-blue-700 hover:underline">
            Product settings
          </Link>
        ) : null}
      </div>
      {panes.length === 0 ? (
        <EmptyState title="No apps linked">
          {actor.role === 'admin' ? 'Link an Apple or Google app in the product settings.' : 'Ask an administrator to link an app.'}
        </EmptyState>
      ) : (
        <div className="grid gap-4 xl:grid-cols-2">
          {panes.map((v) => (
            <StorePane key={v.app.id} productId={product.id} view={v} now={now} isAdmin={actor.role === 'admin'} />
          ))}
        </div>
      )}
    </div>
  );
}
