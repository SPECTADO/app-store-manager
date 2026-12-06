import { notFound } from 'next/navigation';
import { AppleProduction } from '@/components/production/apple-production';
import { NoAppLinked, ReleaseLoadError } from '@/components/release/release-shell';
import { type ActionResult, fromStoreError } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import { type AppleProductionView, appStoreConnectUrl, findAppleReleaseApp, getAppleProduction } from '@/lib/services/apple-release';

export const dynamic = 'force-dynamic';

/** Production, Apple: the live version and the one-step send (ADR-0015: a fresh release context, never the snapshot). */
export default async function AppleProductionPage({ params }: { params: Promise<{ productId: string }> }) {
  await requireUser();
  const { productId } = await params;
  const found = findAppleReleaseApp(productId);
  if (!found) notFound();
  const { product, app } = found;

  let view: AppleProductionView | null = null;
  let error: ActionResult | null = null;
  if (app) {
    try {
      view = await getAppleProduction(app.id);
    } catch (e) {
      error = fromStoreError(e);
    }
  }

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">{product.name}: App Store production</h1>
      {!app ? (
        <NoAppLinked store="Apple" productId={product.id} />
      ) : view ? (
        <AppleProduction view={view} />
      ) : error ? (
        <ReleaseLoadError result={error} consoleUrl={appStoreConnectUrl(app.storeRef)} consoleLabel="Open in App Store Connect" />
      ) : null}
    </div>
  );
}
