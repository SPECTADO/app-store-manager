import { notFound, redirect } from 'next/navigation';

export const dynamic = 'force-dynamic';

/** The old TestFlight page: now the Apple channel list; `?group=<id>` goes to that group's detail page. */
export default async function OldTestFlightPage({
  params,
  searchParams,
}: {
  params: Promise<{ productId: string }>;
  searchParams: Promise<{ group?: string }>;
}) {
  const { productId } = await params;
  const { group } = await searchParams;
  if (!productId) notFound();
  const base = `/products/${encodeURIComponent(productId)}/channels/apple`;
  redirect(group ? `${base}/${encodeURIComponent(group)}` : base);
}
