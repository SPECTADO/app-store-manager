import type { ChannelRow, SnapshotEntry, Store } from '@/lib/domain/types';

const productBase = (productId: string) => `/products/${encodeURIComponent(productId)}`;

/**
 * Where an attention entry is resolved, from `entry.refs` (design v2-rework §1.2). Apple: version / submission /
 * phased refs go to the production view, a build ref to the page of the TestFlight group that holds it (the channel
 * list when the group is not known). Google: the production track goes to the
 * production view, a testing track to its channel page. Falls back to the product overview.
 */
export function entryHref(productId: string, store: Store, entry: Pick<SnapshotEntry, 'refs'>): string {
  const base = productBase(productId);
  const { refs } = entry;
  if (store === 'apple') {
    if (refs.versionId || refs.submissionId || refs.phasedId) return `${base}/production/apple`;
    if (refs.buildId) return refs.groupId ? `${base}/channels/apple/${encodeURIComponent(refs.groupId)}` : `${base}/channels/apple`;
    return base;
  }
  if (refs.track === 'production') return `${base}/production/google`;
  if (refs.track) return `${base}/channels/google/${encodeURIComponent(refs.track)}`;
  return base;
}

/**
 * Link of a channel row (design v2-rework §1.2): production -> the production view, a TestFlight group or a Play
 * track -> its channel page. A row without its group id / track falls back to the channel list.
 */
export function channelHref(productId: string, row: Pick<ChannelRow, 'store' | 'kind' | 'groupId' | 'track'>): string {
  const base = productBase(productId);
  if (row.kind === 'production') return `${base}/production/${row.store}`;
  if (row.store === 'apple') return row.groupId ? `${base}/channels/apple/${encodeURIComponent(row.groupId)}` : `${base}/channels/apple`;
  return row.track ? `${base}/channels/google/${encodeURIComponent(row.track)}` : `${base}/channels/google`;
}
