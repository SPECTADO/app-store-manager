import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { ProductTabs } from '@/components/product/product-tabs';
import { requireUser } from '@/lib/auth/guards';
import { getProductView } from '@/lib/services/queries';

export const dynamic = 'force-dynamic';

/** Tabs above every product page. Renders no <h1>: each page owns its heading. */
export default async function ProductLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ productId: string }>;
}) {
  const actor = await requireUser();
  const { productId } = await params;
  const product = getProductView(productId);
  if (!product) notFound();
  return (
    <>
      <ProductTabs
        productId={product.id}
        isAdmin={actor.role === 'admin'}
        linked={{ apple: product.apple !== null, google: product.google !== null }}
      />
      {children}
    </>
  );
}
