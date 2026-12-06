import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { BucketChip } from '@/components/ui/bucket-chip';
import { StatsLines } from '@/components/stats/stats-lines';
import { SyncAge } from '@/components/ui/sync-age';
import type { DashboardCell } from '@/lib/domain/dashboard';
import { ChannelRows } from './channel-rows';
import { entryHref } from './entry-link';

export interface StoreCellProps {
  cell: DashboardCell | null;
  productId: string;
  now: number;
}

/** One store column of a dashboard row (screens.md §3): channel rows, stats, attention chips, sync age. */
export function StoreCell({ cell, productId, now }: StoreCellProps) {
  if (!cell) return <span className="text-sm text-gray-400">Not linked</span>;
  const s = cell.snapshot;
  const attention = [...cell.needsAction, ...cell.rejected];
  return (
    <div className="space-y-2">
      <ChannelRows productId={productId} channels={cell.channels} />
      <StatsLines stats={cell.stats} />
      {attention.length > 0 ? (
        <ul className="flex flex-wrap gap-1" aria-label="Attention">
          {attention.map((e) => (
            <li key={e.key}>
              <Link href={entryHref(productId, cell.store, e)} title={e.hint ?? e.rawState}>
                <BucketChip bucket={e.bucket} title={e.hint ?? e.rawState} />
                <span className="sr-only"> {e.label}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {!cell.reviewStateKnown ? <Badge tone="warning">review state unknown</Badge> : null}
      <SyncAge
        hasSnapshot={s !== null}
        {...(s ? { status: s.status, fetchedAt: s.dataFetchedAt } : {})}
        {...(s?.status === 'error' && s.error ? { errorMessage: s.error.message } : {})}
        deferredUntil={cell.freshness.kind === 'deferred' ? cell.freshness.until : null}
        now={now}
      />
    </div>
  );
}
