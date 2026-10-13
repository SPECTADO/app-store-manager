import type { SnapshotEntry } from '@/lib/domain/types';

/** One-line rollout suffix: "phased day 3 of 7", "staged 20 %", "halted at 20 %". */
export function rolloutText(entry: Pick<SnapshotEntry, 'rollout'>): string | null {
  const r = entry.rollout;
  if (!r) return null;
  if (r.kind === 'phased') {
    if (r.state === 'PAUSED') return `phased, paused${r.day ? ` on day ${r.day}` : ''}`;
    if (r.state === 'INACTIVE') return 'phased release armed';
    return r.day ? `phased day ${Math.min(r.day, 7)} of 7` : 'phased';
  }
  const pct = r.fraction !== null ? ` ${Math.round(r.fraction * 1000) / 10} %` : '';
  return r.status === 'halted' ? `halted${r.fraction !== null ? ` at${pct}` : ''}` : `staged${pct}`;
}

/** "3.2.0 (812)" style label of an entry plus its rollout suffix. */
export function entryTitle(entry: Pick<SnapshotEntry, 'label' | 'rollout'>): string {
  const r = rolloutText(entry);
  return r ? `${entry.label}, ${r}` : entry.label;
}
