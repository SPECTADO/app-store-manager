import Link from 'next/link';
import { ChannelStateBadge } from '@/components/ui/channel-state-badge';
import type { ChannelRow, ChannelSlot } from '@/lib/domain/types';
import { channelHref } from './entry-link';
import { rolloutText } from './entry-text';

/** "3.2.0 (812)", "3.2.0" or "812"; null when the slot has neither. */
export function slotLabel(slot: ChannelSlot): string | null {
  if (slot.version && slot.build) return `${slot.version} (${slot.build})`;
  return slot.version ?? slot.build;
}

function slotTitle(slot: ChannelSlot): string {
  return `${slot.rawState}${slot.hint ? `: ${slot.hint}` : ''}`;
}

/**
 * One line per channel (design v2-rework §3.1): name (link), the current version and build with its state, and an
 * optional "next" line ("next 101 Halted 5 %") for a newer item, including a rollout over the current version.
 * Shared by the dashboard store cell and the product overview.
 */
export function ChannelRows({ productId, channels }: { productId: string; channels: readonly ChannelRow[] }) {
  if (channels.length === 0) return <p className="text-sm text-gray-400">No channel data yet.</p>;
  return (
    <ul className="divide-y divide-gray-100" aria-label="Channels">
      {channels.map((row) => {
        // The main line is what the channel serves now; a newer item (also a rollout over it) is the "next" line.
        const slot = row.current;
        const label = slot ? slotLabel(slot) : null;
        const rollout = slot ? rolloutText(slot) : null;
        const nextLabel = row.next ? slotLabel(row.next) : null;
        return (
          <li key={row.key} className="py-1 text-sm" data-channel={row.key}>
            <div className="flex flex-wrap items-baseline gap-x-2">
              <Link href={channelHref(productId, row)} className="font-medium text-blue-700 hover:underline">
                {row.name}
              </Link>
              <span className="text-gray-700">{label ?? <span className="text-gray-400">-</span>}</span>
              <ChannelStateBadge state={slot ? slot.state : row.state} quiet={slot?.quiet === true} title={slot ? slotTitle(slot) : undefined} />
              {rollout ? <span className="text-xs text-gray-500">{rollout}</span> : null}
            </div>
            {row.next ? (
              <div className="text-xs text-gray-500" title={slotTitle(row.next)}>
                next {nextLabel ?? ''} <ChannelStateBadge state={row.next.state} quiet={row.next.quiet === true} />
                {rolloutText(row.next) ? ` ${rolloutText(row.next)}` : ''}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
