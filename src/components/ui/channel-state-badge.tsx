import { CHANNEL_STATE_META } from '@/lib/domain/channels';
import type { ChannelState } from '@/lib/domain/types';
import { Badge, type Tone } from './badge';

/** Badge tone of each tone name of CHANNEL_STATE_META (design v2-rework §3.1: one table of labels and tones). */
const TONE: Record<(typeof CHANNEL_STATE_META)[ChannelState]['tone'], Tone> = {
  green: 'success',
  blue: 'info',
  amber: 'warning',
  red: 'danger',
  gray: 'neutral',
};

/** Label and tone of a channel state; a quiet slot (a plain draft) is gray "Draft"; 'empty' is always gray. */
export function channelStateMeta(state: ChannelState, quiet?: boolean): { label: string; tone: Tone } {
  if (quiet && state !== 'empty') return { label: 'Draft', tone: 'neutral' };
  const { label, tone } = CHANNEL_STATE_META[state];
  return { label, tone: TONE[tone] };
}

export function ChannelStateBadge({ state, title, quiet }: { state: ChannelState; title?: string; quiet?: boolean }) {
  const { label, tone } = channelStateMeta(state, quiet);
  return (
    <Badge tone={tone} title={title}>
      {label}
    </Badge>
  );
}
