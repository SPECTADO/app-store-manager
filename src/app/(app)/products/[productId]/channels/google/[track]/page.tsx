import Link from 'next/link';
import { notFound } from 'next/navigation';
import { JoinLinkCard } from '@/components/channels/google/join-link-card';
import { ReleasesCard } from '@/components/channels/google/releases-card';
import { TestersCard } from '@/components/channels/google/testers-card';
import { PromoteForm } from '@/components/play/promote-form';
import { PromoteReview } from '@/components/play/promote-review';
import { Alert } from '@/components/ui/alert';
import { EmptyState } from '@/components/ui/empty-state';
import { fromStoreError } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import { classifyTrack } from '@/lib/domain/classify-google';
import {
  type PlayChannelView,
  type PromoteReview as PromoteReviewData,
  getPlayChannel,
  previewPromote,
} from '@/lib/services/play-tracks';
import { PLAY_CONSOLE_URL, getProductView } from '@/lib/services/queries';

export const dynamic = 'force-dynamic';

interface SearchParams {
  promote?: string;
  versionCode?: string;
  manualVersionCode?: string;
  notes?: string;
}

function errorText(e: unknown): string {
  const r = fromStoreError(e);
  return r.ok ? 'Something went wrong' : r.error.message;
}

/** One Play testing channel: releases, send a build to it, read-only tester groups, the stored join link. */
export default async function PlayChannelPage({
  params,
  searchParams,
}: {
  params: Promise<{ productId: string; track: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const actor = await requireUser();
  const { productId, track: rawTrack } = await params;
  const track = decodeURIComponent(rawTrack);
  const sp = await searchParams;
  const product = getProductView(productId);
  if (!product?.google) notFound();
  const kind = classifyTrack(track).kind;
  if (kind !== 'internal' && kind !== 'closed' && kind !== 'open') notFound();
  const storeAppId = product.google.app.id;

  const header = (
    <h1 className="text-xl font-semibold">
      <Link href={`/products/${product.id}`} className="text-gray-500 hover:underline">
        {product.name}
      </Link>{' '}
      /{' '}
      <Link href={`/products/${product.id}/channels/google`} className="text-gray-500 hover:underline">
        Google Play channels
      </Link>{' '}
      / <span className="font-mono">{track}</span>
    </h1>
  );

  let channel: PlayChannelView;
  try {
    channel = await getPlayChannel(storeAppId, track);
  } catch (e) {
    return (
      <div className="space-y-4">
        {header}
        <Alert tone="danger">{errorText(e)}</Alert>
      </div>
    );
  }

  let review: PromoteReviewData | null = null;
  let reviewError: string | null = null;
  const versionCode = (sp.versionCode || sp.manualVersionCode || '').trim();
  if (sp.promote === '1' && versionCode) {
    try {
      review = await previewPromote({
        storeAppId,
        versionCode,
        track,
        ...(sp.notes?.trim() ? { notes: sp.notes.slice(0, 500) } : {}),
      });
    } catch (e) {
      reviewError = errorText(e);
    }
  } else if (sp.promote === '1') {
    reviewError = 'Select a build or enter a versionCode, then choose Review.';
  }

  return (
    <div className="space-y-6">
      {header}
      <ReleasesCard releases={channel.releases} />
      {channel.promote.candidates.length === 0 ? (
        <EmptyState title="No builds uploaded yet">Upload a build in Play Console first.</EmptyState>
      ) : (
        <PromoteForm
          productId={product.id}
          track={track}
          ctx={channel.promote}
          values={{ versionCode: sp.versionCode, manualVersionCode: sp.manualVersionCode, notes: sp.notes }}
        />
      )}
      {reviewError ? <Alert tone="danger">{reviewError}</Alert> : null}
      {review ? <PromoteReview storeAppId={storeAppId} review={review} notes={sp.notes?.trim() ? sp.notes.slice(0, 500) : undefined} /> : null}
      <TestersCard testers={channel.testers} consoleUrl={PLAY_CONSOLE_URL} />
      <JoinLinkCard storeAppId={storeAppId} track={track} link={channel.joinLink} isAdmin={actor.role === 'admin'} />
    </div>
  );
}
