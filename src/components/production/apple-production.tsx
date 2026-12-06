import { AppleWizard } from '@/components/release/apple-wizard';
import type { AppleProductionView } from '@/lib/services/apple-release';
import { AppleLiveCard } from './apple-live-card';

/** Production, Apple: the live state on top, then the pending version panel (send, review, release, rollout). */
export function AppleProduction({ view }: { view: AppleProductionView }) {
  return (
    <div className="space-y-4">
      <AppleLiveCard live={view.live} appName={view.appName} consoleUrl={view.consoleUrl} />
      <AppleWizard view={view} />
    </div>
  );
}
