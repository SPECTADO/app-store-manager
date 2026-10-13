import { Badge, type Tone } from './badge';
import { type TimeInput, currentTime, formatRelative, toMs } from './relative-time';

export interface SyncAgeProps {
  /** false = no snapshot row yet */
  hasSnapshot: boolean;
  status?: 'ok' | 'error';
  /** data_fetched_at; null/undefined = never synced successfully */
  fetchedAt?: TimeInput | null;
  /** error.kind message of a failed sync (data from <age> is still shown) */
  errorMessage?: string;
  /** account deferredUntil (epoch ms) */
  deferredUntil?: number | null;
  now?: number;
}

const MIN = 60_000;

/** Staleness chip, sync.md §6. */
export function SyncAge({
  hasSnapshot,
  status = 'ok',
  fetchedAt,
  errorMessage,
  deferredUntil,
  now: nowProp,
}: SyncAgeProps) {
  const now = nowProp ?? currentTime();
  if (!hasSnapshot) return <Badge tone="neutral">waiting for first sync</Badge>;
  const fetched = fetchedAt == null ? null : toMs(fetchedAt);
  const age = fetched === null || Number.isNaN(fetched) ? null : now - fetched;
  const paused = deferredUntil != null && deferredUntil > now;

  let tone: Tone;
  let text: string;
  if (age === null) {
    tone = 'danger';
    text = 'never synced';
  } else if (age > 60 * MIN) {
    tone = 'danger';
    text = `stale: synced ${formatRelative(fetched ?? now, now)}`;
  } else if (age > 15 * MIN) {
    tone = 'warning';
    text = `synced ${formatRelative(fetched ?? now, now)}`;
  } else {
    tone = 'neutral';
    text = `synced ${formatRelative(fetched ?? now, now)}`;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <Badge tone={tone}>{text}</Badge>
      {status === 'error' ? (
        <Badge tone="danger" title={errorMessage}>
          {errorMessage ? `sync error: ${errorMessage}` : 'sync error'}
        </Badge>
      ) : null}
      {paused ? <Badge tone="neutral">paused: Apple rate budget</Badge> : null}
    </span>
  );
}
