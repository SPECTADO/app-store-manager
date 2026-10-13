import { notFound } from 'next/navigation';
import { AppSyncAge } from '@/components/product/sync-status';
import { BuildsTable } from '@/components/testflight/builds-table';
import { GroupsList } from '@/components/testflight/groups-list';
import { TestersPanel } from '@/components/testflight/testers-panel';
import { Alert } from '@/components/ui/alert';
import { EmptyState } from '@/components/ui/empty-state';
import { currentTime } from '@/components/ui/relative-time';
import Link from 'next/link';
import { requireUser } from '@/lib/auth/guards';
import { fromStoreError } from '@/lib/actions/result';
import { getProductView } from '@/lib/services/queries';
import { type BetaReviewInfo, betaReviewInfo, listGroupTesters } from '@/lib/services/testflight';
import type { AppleTester } from '@/lib/stores/apple/types';

export const dynamic = 'force-dynamic';

export default async function TestFlightPage({
  params,
  searchParams,
}: {
  params: Promise<{ productId: string }>;
  searchParams: Promise<{ group?: string }>;
}) {
  await requireUser();
  const { productId } = await params;
  const { group: groupId } = await searchParams;
  const product = getProductView(productId);
  if (!product) notFound();
  const view = product.apple;
  const now = currentTime();

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h1 className="text-xl font-semibold">
        <Link href={`/products/${product.id}`} className="text-gray-500 hover:underline">
          {product.name}
        </Link>{' '}
        / TestFlight
      </h1>
      {view ? <AppSyncAge view={view} now={now} /> : null}
    </div>
  );
  if (!view) {
    return (
      <div className="space-y-4">
        {header}
        <EmptyState title="No Apple app linked to this product" />
      </div>
    );
  }
  const apple = view.snapshot?.data?.apple ?? null;
  if (!apple) {
    return (
      <div className="space-y-4">
        {header}
        <EmptyState title="Waiting for the first sync">Use Refresh now on the product page.</EmptyState>
      </div>
    );
  }

  // Precheck only the builds that could be submitted (external group, ready for beta submission): 3 calls each.
  const candidates = apple.builds.filter(
    (b) => b.externalState === 'READY_FOR_BETA_SUBMISSION' && b.groupIds.some((g) => apple.groups.find((x) => x.id === g && !x.isInternal)),
  );
  const prechecks: Record<string, { info: BetaReviewInfo | null; failed: boolean }> = {};
  await Promise.all(
    candidates.map(async (b) => {
      try {
        prechecks[b.id] = { info: await betaReviewInfo(view.app.id, b.id), failed: false };
      } catch {
        prechecks[b.id] = { info: null, failed: true };
      }
    }),
  );

  const group = groupId ? apple.groups.find((g) => g.id === groupId) : undefined;
  let testers: AppleTester[] = [];
  let testersError: string | null = null;
  if (group) {
    try {
      testers = await listGroupTesters(view.app.id, group.id);
    } catch (e) {
      const r = fromStoreError(e);
      testersError = r.ok ? 'Could not read the testers' : r.error.message;
    }
  }

  return (
    <div className="space-y-6">
      {header}
      <section className="space-y-2">
        <h2 className="text-sm font-semibold">Builds</h2>
        {apple.builds.length === 0 ? (
          <EmptyState title="No builds uploaded yet" />
        ) : (
          <BuildsTable storeAppId={view.app.id} builds={apple.builds} groups={apple.groups} prechecks={prechecks} now={now} />
        )}
      </section>
      <section className="space-y-2">
        <h2 className="text-sm font-semibold">Groups</h2>
        <GroupsList productId={product.id} groups={apple.groups} selected={group?.id} />
      </section>
      {groupId && !group ? <Alert tone="warning">That group does not belong to this app.</Alert> : null}
      {testersError ? <Alert tone="danger">{testersError}</Alert> : null}
      {group && !testersError ? <TestersPanel storeAppId={view.app.id} group={group} testers={testers} /> : null}
    </div>
  );
}
