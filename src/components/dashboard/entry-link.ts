import type { SnapshotEntry, Store } from '@/lib/domain/types';

/**
 * Where an attention entry is resolved, from `entry.refs` (screens.md §3 dashboard). Apple: a build ref goes to
 * TestFlight, version / submission / phased refs go to the release wizard. Google: the production track goes to the
 * release wizard, testing tracks to the tracks screen. Falls back to the product overview.
 */
export function entryHref(productId: string, store: Store, entry: Pick<SnapshotEntry, 'refs'>): string {
  const base = `/products/${encodeURIComponent(productId)}`;
  const { refs } = entry;
  if (store === 'apple') {
    if (refs.versionId || refs.submissionId || refs.phasedId) return `${base}/release/apple`;
    if (refs.buildId) return `${base}/apple#build-${encodeURIComponent(refs.buildId)}`;
    return base;
  }
  if (refs.track === 'production') return `${base}/release/google`;
  if (refs.track) return `${base}/google`;
  return base;
}
