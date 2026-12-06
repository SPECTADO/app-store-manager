import { ChannelStateBadge } from '@/components/ui/channel-state-badge';
import type { PlayLiveRelease } from '@/lib/services/google-release';

const pct = (f: number | null) => (f === null ? null : `${Math.round(f * 1000) / 10} %`);

/** "rolling out to 20 % of users", "halted at 20 %", "live for all users". */
export function liveDetail(r: Pick<PlayLiveRelease, 'state' | 'fraction'>): string {
  const p = pct(r.fraction);
  if (r.state === 'rolling_out') return p ? `Rolling out to ${p} of users` : 'Rolling out';
  if (r.state === 'halted') return p ? `Halted at ${p}` : 'Halted';
  return 'Live for all users';
}

/**
 * What users get on the production track now: the fully live release and, during a staged rollout, the rolling or
 * halted one next to it (design v2-rework §3.1 / §4.4). The state comes from the domain slot mapping.
 */
export function PlayLive({ live }: { live: PlayLiveRelease[] }) {
  if (live.length === 0) return <p className="text-sm text-gray-600">Nothing is live on production yet.</p>;
  return (
    <ul className="space-y-2" aria-label="Live production releases">
      {live.map((r) => (
        <li key={r.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-gray-200 px-3 py-2 text-sm">
          <span className="font-medium">{r.name ?? `build ${r.build ?? '?'}`}</span>
          <span className="font-mono text-xs text-gray-600">versionCode {r.versionCodes.join(', ')}</span>
          <ChannelStateBadge state={r.state} title={r.rawState} />
          <span className="text-gray-700">{liveDetail(r)}</span>
          {r.lifecycle ? <span className="font-mono text-xs text-gray-500">{r.lifecycle}</span> : null}
        </li>
      ))}
    </ul>
  );
}
