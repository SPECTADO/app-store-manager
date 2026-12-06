import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { ChannelStateBadge } from '@/components/ui/channel-state-badge';
import type { PlayChannelView } from '@/lib/services/play-tracks';

/** Releases on a track with their channel state (`playReleaseSlot`), newest versionCode first. */
export function ReleasesCard({ releases }: { releases: PlayChannelView['releases'] }) {
  return (
    <Card>
      <CardHeader title="Releases on this track" />
      <CardBody>
        {releases.length === 0 ? (
          <p className="text-sm text-gray-500">No releases on this track.</p>
        ) : (
          <ul className="space-y-2 text-sm">
            {releases.map((r) => (
              <li key={r.versionCodes.join(',')} className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{r.slot.version ?? `versionCode ${r.slot.build ?? '-'}`}</span>
                <span className="text-xs text-gray-500">codes {r.versionCodes.join(', ')}</span>
                <ChannelStateBadge state={r.slot.state} title={r.slot.rawState} quiet={r.slot.quiet === true} />
                {r.slot.rollout?.kind === 'staged' && r.slot.rollout.fraction !== null ? (
                  <span className="text-xs">{Math.round(r.slot.rollout.fraction * 1000) / 10} %</span>
                ) : null}
                {r.slot.hint ? <span className="text-xs text-gray-500">{r.slot.hint}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}
