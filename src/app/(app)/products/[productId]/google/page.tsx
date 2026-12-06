import { redirect } from 'next/navigation';
import { requireUser } from '@/lib/auth/guards';

export const dynamic = 'force-dynamic';

/** The old Play tracks page: the channels page replaced it (design v2-rework §4.6). */
export default async function LegacyGooglePage({ params }: { params: Promise<{ productId: string }> }) {
  await requireUser();
  const { productId } = await params;
  redirect(`/products/${productId}/channels/google`);
}
