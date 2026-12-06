import { redirect } from 'next/navigation';

export const dynamic = 'force-dynamic';

/** The release wizard moved to Production (design v2-rework §1.1). */
export default async function AppleReleaseRedirect({ params }: { params: Promise<{ productId: string }> }) {
  const { productId } = await params;
  redirect(`/products/${productId}/production/apple`);
}
