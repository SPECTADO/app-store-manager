import { notFound } from 'next/navigation';
import { AppleWizard } from '@/components/release/apple-wizard';
import { NoAppLinked, ReleaseLoadError, ReleaseShell } from '@/components/release/release-shell';
import { type ActionResult, fromStoreError } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import { type AppleWizardView, appStoreConnectUrl, findAppleReleaseApp, getAppleWizard } from '@/lib/services/apple-release';

export const dynamic = 'force-dynamic';

/** Apple release wizard: always derived from a fresh release context (ADR-0015), never from the snapshot. */
export default async function AppleReleasePage({ params }: { params: Promise<{ productId: string }> }) {
  await requireUser();
  const { productId } = await params;
  const found = findAppleReleaseApp(productId);
  if (!found) notFound();
  const { product, app } = found;

  let view: AppleWizardView | null = null;
  let error: ActionResult | null = null;
  if (app) {
    try {
      view = await getAppleWizard(app.id);
    } catch (e) {
      error = fromStoreError(e);
    }
  }

  return (
    <ReleaseShell productId={product.id} productName={product.name} storeLabel="App Store">
      {!app ? (
        <NoAppLinked store="Apple" productId={product.id} />
      ) : view ? (
        <AppleWizard view={view} />
      ) : error ? (
        <ReleaseLoadError result={error} consoleUrl={appStoreConnectUrl(app.storeRef)} consoleLabel="Open in App Store Connect" />
      ) : null}
    </ReleaseShell>
  );
}
