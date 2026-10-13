import { notFound } from 'next/navigation';
import { PlayWizard } from '@/components/release/play-wizard';
import { NoAppLinked, ReleaseLoadError, ReleaseShell } from '@/components/release/release-shell';
import { type ActionResult, fromStoreError } from '@/lib/actions/result';
import { requireUser } from '@/lib/auth/guards';
import { PLAY_CONSOLE_URL, type PlayWizardView, findPlayReleaseApp, getPlayWizard } from '@/lib/services/google-release';

export const dynamic = 'force-dynamic';

/** Play release wizard: always derived from a fresh release context (one edit, ADR-0015), never from the snapshot. */
export default async function PlayReleasePage({ params }: { params: Promise<{ productId: string }> }) {
  await requireUser();
  const { productId } = await params;
  const found = findPlayReleaseApp(productId);
  if (!found) notFound();
  const { product, app } = found;

  let view: PlayWizardView | null = null;
  let error: ActionResult | null = null;
  if (app) {
    try {
      view = await getPlayWizard(app.id);
    } catch (e) {
      error = fromStoreError(e);
    }
  }

  return (
    <ReleaseShell productId={product.id} productName={product.name} storeLabel="Google Play">
      {!app ? (
        <NoAppLinked store="Google Play" productId={product.id} />
      ) : view ? (
        <PlayWizard view={view} />
      ) : error ? (
        <ReleaseLoadError result={error} consoleUrl={PLAY_CONSOLE_URL} consoleLabel="Open Play Console" />
      ) : null}
    </ReleaseShell>
  );
}
