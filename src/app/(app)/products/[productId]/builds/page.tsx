import { notFound, redirect } from 'next/navigation';
import { requireUser } from '@/lib/auth/guards';
import { getProductView } from '@/lib/services/queries';

export const dynamic = 'force-dynamic';

/** Function index: redirects to the first linked store (Apple first), or to the overview when none is linked. */
export default async function BuildsIndexPage({ params }: { params: Promise<{ productId: string }> }) {
  await requireUser();
  const { productId } = await params;
  const product = getProductView(productId);
  if (!product) notFound();
  if (product.apple) redirect(`/products/${product.id}/builds/apple`);
  if (product.google) redirect(`/products/${product.id}/builds/google`);
  redirect(`/products/${product.id}`);
}
