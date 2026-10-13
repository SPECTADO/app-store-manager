import type { ApplePendingStage, PlayReleaseStage } from '@/lib/domain/types';
import type { PhasedReleaseState } from '@/lib/stores/apple/types';
import { Badge, type Tone } from './badge';

type StateKind =
  | { kind: 'apple'; stage: ApplePendingStage }
  | { kind: 'google'; stage: PlayReleaseStage }
  | { kind: 'phased'; stage: PhasedReleaseState };

const APPLE: Record<ApplePendingStage, [string, Tone]> = {
  settling: ['Settling', 'neutral'],
  none: ['No pending version', 'neutral'],
  draft: ['Draft', 'neutral'],
  ready_for_review: ['Ready for review', 'info'],
  in_review: ['In review', 'warning'],
  unresolved: ['Unresolved issues', 'danger'],
  awaiting_release: ['Awaiting release', 'warning'],
  releasing: ['Releasing', 'info'],
};
const GOOGLE: Record<PlayReleaseStage, [string, Tone]> = {
  idle: ['Idle', 'neutral'],
  draft: ['Draft', 'neutral'],
  in_review: ['In review', 'warning'],
  not_sent: ['Not sent for review', 'warning'],
  approved_unpublished: ['Approved, not published', 'warning'],
  rejected: ['Rejected', 'danger'],
  rolling_out: ['Rolling out', 'info'],
  halted: ['Halted', 'danger'],
  halted_no_fraction: ['Halted', 'danger'],
};
const PHASED: Record<PhasedReleaseState, [string, Tone]> = {
  INACTIVE: ['Phased release armed', 'neutral'],
  ACTIVE: ['Phased release active', 'info'],
  PAUSED: ['Phased release paused', 'warning'],
  COMPLETE: ['Phased release complete', 'success'],
};

export function stateMeta(s: StateKind): { label: string; tone: Tone } {
  const [label, tone] =
    s.kind === 'apple' ? APPLE[s.stage] : s.kind === 'google' ? GOOGLE[s.stage] : PHASED[s.stage];
  return { label, tone };
}

/** Release-stage badge for Apple pending stage, Play stage or Apple phased-release state. */
export function StateBadge(props: StateKind & { title?: string }) {
  const { label, tone } = stateMeta(props);
  return (
    <Badge tone={tone} title={props.title}>
      {label}
    </Badge>
  );
}
