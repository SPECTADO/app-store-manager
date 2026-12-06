import { redirect } from 'next/navigation';

export const dynamic = 'force-dynamic';

/** Moved to Production · Google Play (design v2-rework §1.1). */
export default async function PlayReleaseRedirect({ params }: { params: Promise<{ productId: string }> }) {
  const { productId } = await params;
  redirect(`/products/${productId}/production/google`);
}
