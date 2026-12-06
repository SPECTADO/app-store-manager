import Link from 'next/link';
import { notFound } from 'next/navigation';
import { GroupBuilds } from '@/components/channels/apple/group-builds';
import { PublicLinkCard } from '@/components/channels/apple/public-link';
import { SendBuild, type SendOption } from '@/components/channels/apple/send-build';
import { TestersPanel } from '@/components/channels/apple/testers-panel';
import { NoAppLinked } from '@/components/release/release-shell';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { currentTime } from '@/components/ui/relative-time';
import { type ActionResult, fromStoreError } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import { getProductView } from '@/lib/services/queries';
import { type AppleChannelView, getAppleChannel } from '@/lib/services/testflight';
import { FormMessage } from '@/components/ui/form-message';

export const dynamic = 'force-dynamic';

function optionsOf(view: AppleChannelView): SendOption[] {
  return view.candidates.map((c) => ({
    buildId: c.build.id,
    label: `${c.build.marketingVersion ?? '?'} (${c.build.number})`,
    refusal: c.refusal,
    needsReview: c.steps.includes('submitBetaReview'),
    blockers: c.review?.blockers ?? [],
    warnings: c.review?.warnings ?? [],
    inGroup: c.build.groupIds.includes(view.group.id),
  }));
}

/** Channel detail, Apple: one TestFlight group read fresh (builds, testers, the "Send a build" picker). */
export default async function AppleChannelPage({ params }: { params: Promise<{ productId: string; groupId: string }> }) {
  await requireUser();
  const { productId, groupId } = await params;
  const product = getProductView(productId);
  if (!product) notFound();
  const app = product.apple?.app;
  const now = currentTime();

  let view: AppleChannelView | null = null;
  let error: ActionResult | null = null;
  if (app) {
    try {
      view = await getAppleChannel(app.id, groupId);
    } catch (e) {
      error = fromStoreError(e);
    }
  }

  const back = (
    <Link href={`/products/${product.id}/channels/apple`} className="text-gray-500 hover:underline">
      Channels · Apple
    </Link>
  );
  if (!app) {
    return (
      <div className="space-y-4">
        <h1 className="text-xl font-semibold">{back}</h1>
        <NoAppLinked store="Apple" productId={product.id} />
      </div>
    );
  }
  if (!view) {
    return (
      <div className="space-y-4">
        <h1 className="text-xl font-semibold">{back}</h1>
        {error ? <FormMessage result={error} /> : null}
      </div>
    );
  }

  const { group } = view;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-xl font-semibold">
          {back} / {group.name}
        </h1>
        <Badge tone="neutral">{group.isInternal ? 'Internal' : 'External'}</Badge>
        {group.hasAccessToAllBuilds ? (
          <Badge title="Builds are distributed automatically: send and remove are disabled">all builds</Badge>
        ) : null}
      </div>

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">Builds in this group</h2>
        <GroupBuilds storeAppId={app.id} group={group} builds={view.builds} now={now} />
      </section>

      {group.hasAccessToAllBuilds ? (
        <Alert tone="info">This group receives all builds automatically: there is nothing to send or remove.</Alert>
      ) : (
        <Card>
          <CardHeader title="Send a build" />
          <CardBody className="space-y-2">
            <SendBuild
              storeAppId={app.id}
              groupId={group.id}
              groupName={group.name}
              isInternal={group.isInternal}
              options={optionsOf(view)}
            />
            <p className="text-xs text-gray-500">
              The newest 200 builds. Older builds: use the{' '}
              <Link href={`/products/${product.id}/builds/apple`} className="text-blue-700 underline">
                Builds page
              </Link>
              .
            </p>
          </CardBody>
        </Card>
      )}

      {group.isInternal ? null : <PublicLinkCard storeAppId={app.id} group={group} />}

      <TestersPanel storeAppId={app.id} group={group} testers={view.testers} error={view.testersError} />
    </div>
  );
}
