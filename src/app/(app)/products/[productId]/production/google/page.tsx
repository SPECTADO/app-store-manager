import { notFound } from 'next/navigation';
import { PlayWizard } from '@/components/release/play-wizard';
import { NoAppLinked, ReleaseLoadError } from '@/components/release/release-shell';
import { type ActionResult, fromStoreError } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import { PLAY_CONSOLE_URL, type PlayProductionView, findPlayReleaseApp, getPlayProduction } from '@/lib/services/google-release';

export const dynamic = 'force-dynamic';

/** Production, Google Play: always derived from a fresh release context (one edit, ADR-0015), never from the snapshot. */
export default async function PlayProductionPage({ params }: { params: Promise<{ productId: string }> }) {
  await requireUser();
  const { productId } = await params;
  const found = findPlayReleaseApp(productId);
  if (!found) notFound();
  const { product, app } = found;

  let view: PlayProductionView | null = null;
  let error: ActionResult | null = null;
  if (app) {
    try {
      view = await getPlayProduction(app.id);
    } catch (e) {
      error = fromStoreError(e);
    }
  }

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Production · Google Play</h1>
      {!app ? (
        <NoAppLinked store="Google Play" productId={product.id} />
      ) : view ? (
        <PlayWizard view={view} />
      ) : error ? (
        <ReleaseLoadError result={error} consoleUrl={PLAY_CONSOLE_URL} consoleLabel="Open Play Console" />
      ) : null}
    </div>
  );
}
