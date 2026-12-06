import { ExternalLink } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { buttonClass } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { ChannelStateBadge } from '@/components/ui/channel-state-badge';
import type { AppleLiveView } from '@/lib/services/apple-release';

const RELEASE_TYPE: Record<string, string> = {
  MANUAL: 'Manually, after approval',
  AFTER_APPROVAL: 'Automatically after approval',
};

/** What is live on the App Store now: version, build, state, release type and the phased rollout. */
export function AppleLiveCard({ live, appName, consoleUrl }: { live: AppleLiveView | null; appName: string; consoleUrl: string }) {
  return (
    <Card>
      <CardHeader
        title={`${appName}: live on the App Store`}
        actions={
          <>
            {live ? <ChannelStateBadge state={live.state} title={live.hint ?? undefined} /> : <Badge tone="neutral">Nothing live</Badge>}
            <a href={consoleUrl} target="_blank" rel="noreferrer" className={buttonClass('ghost', 'sm')}>
              <ExternalLink className="size-3.5" aria-hidden />
              Open in App Store Connect
            </a>
          </>
        }
      />
      <CardBody>
        {live ? (
          <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-gray-500">Version</dt>
            <dd className="text-gray-900">{live.versionString}</dd>
            <dt className="text-gray-500">Build</dt>
            <dd className="text-gray-900">
              {live.build ? live.build.number : 'unknown'}
              {live.build?.uploadedDate ? ` (uploaded ${live.build.uploadedDate.slice(0, 10)})` : ''}
              {live.build?.processingState && live.build.processingState !== 'VALID' ? ` · ${live.build.processingState}` : ''}
            </dd>
            <dt className="text-gray-500">Release</dt>
            <dd className="text-gray-900">{(live.releaseType && RELEASE_TYPE[live.releaseType]) || 'unknown'}</dd>
            <dt className="text-gray-500">Phased release</dt>
            <dd className="text-gray-900">
              {live.phased ? `${live.phased.state}${live.phased.day !== null ? `, day ${live.phased.day} of 7` : ''}` : 'off'}
            </dd>
          </dl>
        ) : (
          <p className="text-sm text-gray-600">No version has been released on the App Store yet.</p>
        )}
      </CardBody>
    </Card>
  );
}
