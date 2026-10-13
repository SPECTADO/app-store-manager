import Link from 'next/link';
import { notFound } from 'next/navigation';
import { PromoteForm } from '@/components/play/promote-form';
import { PromoteReview } from '@/components/play/promote-review';
import { TracksTable } from '@/components/play/tracks-table';
import { AppSyncAge } from '@/components/product/sync-status';
import { Alert } from '@/components/ui/alert';
import { buttonClass } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { currentTime } from '@/components/ui/relative-time';
import { fromStoreError } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import {
  type PromoteContext,
  type PromoteReview as PromoteReviewData,
  getPromoteContext,
  getTrackTesters,
  previewPromote,
} from '@/lib/services/play-tracks';
import { getProductView } from '@/lib/services/queries';

export const dynamic = 'force-dynamic';

interface SearchParams {
  testers?: string;
  promote?: string;
  versionCode?: string;
  manualVersionCode?: string;
  track?: string;
  notes?: string;
}

function errorText(e: unknown): string {
  const r = fromStoreError(e);
  return r.ok ? 'Something went wrong' : r.error.message;
}

export default async function PlayTracksPage({
  params,
  searchParams,
}: {
  params: Promise<{ productId: string }>;
  searchParams: Promise<SearchParams>;
}) {
  await requireUser();
  const { productId } = await params;
  const sp = await searchParams;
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
        / Play tracks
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
  const google = view.snapshot?.data?.google ?? null;
  if (!google) {
    return (
      <div className="space-y-4">
        {header}
        <EmptyState title="Waiting for the first sync">Use Refresh now on the product page.</EmptyState>
      </div>
    );
  }

  let testers: { track: string; groups: string[] } | null = null;
  let testersError: string | null = null;
  if (sp.testers) {
    try {
      testers = { track: sp.testers, groups: (await getTrackTesters(view.app.id, sp.testers)).googleGroups };
    } catch (e) {
      testersError = errorText(e);
    }
  }

  let promoteCtx: PromoteContext | null = null;
  let review: PromoteReviewData | null = null;
  let promoteError: string | null = null;
  const versionCode = (sp.versionCode || sp.manualVersionCode || '').trim();
  if (sp.promote === '1') {
    try {
      promoteCtx = await getPromoteContext(view.app.id);
      if (versionCode && sp.track) {
        review = await previewPromote({
          storeAppId: view.app.id,
          versionCode,
          track: sp.track,
          ...(sp.notes?.trim() ? { notes: sp.notes.slice(0, 500) } : {}),
        });
      }
    } catch (e) {
      promoteError = errorText(e);
    }
  }

  return (
    <div className="space-y-6">
      {header}
      <TracksTable productId={product.id} google={google} selected={testers?.track} />
      {testersError ? <Alert tone="danger">{testersError}</Alert> : null}
      {testers ? (
        <Card>
          <CardHeader title={`Tester Google Groups of ${testers.track}`} />
          <CardBody>
            {testers.groups.length === 0 ? (
              <p className="text-sm text-gray-500">No tester groups on this track.</p>
            ) : (
              <ul className="list-disc pl-5 text-sm">
                {testers.groups.map((g) => (
                  <li key={g}>{g}</li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-xs text-gray-500">Read-only: manage testers in Play Console.</p>
          </CardBody>
        </Card>
      ) : null}
      {sp.promote === '1' ? (
        <div className="space-y-4">
          {promoteError ? <Alert tone="danger">{promoteError}</Alert> : null}
          {promoteCtx ? (
            <PromoteForm
              productId={product.id}
              ctx={promoteCtx}
              values={{ versionCode: sp.versionCode, manualVersionCode: sp.manualVersionCode, track: sp.track, notes: sp.notes }}
            />
          ) : null}
          {review ? <PromoteReview storeAppId={view.app.id} review={review} notes={sp.notes?.trim() ? sp.notes.slice(0, 500) : undefined} /> : null}
        </div>
      ) : (
        <Link href={`/products/${product.id}/google?promote=1`} className={buttonClass('primary', 'md')}>
          Promote a build
        </Link>
      )}
    </div>
  );
}
