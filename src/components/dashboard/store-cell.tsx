import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { BucketChip } from '@/components/ui/bucket-chip';
import { StatsLines } from '@/components/stats/stats-lines';
import { SyncAge } from '@/components/ui/sync-age';
import type { DashboardCell } from '@/lib/domain/dashboard';
import type { SnapshotEntry } from '@/lib/domain/types';
import { entryHref } from './entry-link';
import { entryTitle } from './entry-text';

function Line({ label, entries }: { label: string; entries: SnapshotEntry[] }) {
  return (
    <div className="flex gap-2 text-sm">
      <dt className="w-28 shrink-0 text-gray-500">{label}</dt>
      <dd className="min-w-0">
        {entries.length === 0 ? (
          <span className="text-gray-400">-</span>
        ) : (
          entries.map((e) => (
            <div key={e.key} title={`${e.rawState}${e.hint ? `: ${e.hint}` : ''}`}>
              {entryTitle(e)}
              {e.rollout?.kind === 'staged' && e.rollout.status === 'halted' ? (
                <Badge tone="danger" className="ml-1">
                  halted
                </Badge>
              ) : null}
            </div>
          ))
        )}
      </dd>
    </div>
  );
}

export interface StoreCellProps {
  cell: DashboardCell | null;
  productId: string;
  now: number;
}

/** One store column of a dashboard row (screens.md §3): live, testing, pending, attention chips, sync age. */
export function StoreCell({ cell, productId, now }: StoreCellProps) {
  if (!cell) return <span className="text-sm text-gray-400">Not linked</span>;
  const s = cell.snapshot;
  const attention = [...cell.needsAction, ...cell.rejected];
  return (
    <div className="space-y-2">
      <dl className="space-y-1">
        <Line label="Live" entries={cell.live} />
        <Line label="Public testing" entries={cell.publicTesting ? [cell.publicTesting] : []} />
        <div className="flex gap-2 text-sm">
          <dt className="w-28 shrink-0 text-gray-500">Private testing</dt>
          <dd>
            {cell.privateTesting ? entryTitle(cell.privateTesting) : <span className="text-gray-400">-</span>}
            {cell.privateChannelCount > 1 ? (
              <span className="ml-1 text-xs text-gray-500">+{cell.privateChannelCount - 1} channels</span>
            ) : null}
          </dd>
        </div>
        <div className="flex gap-2 text-sm">
          <dt className="w-28 shrink-0 text-gray-500">Pending review</dt>
          <dd>
            {cell.pendingReview.length > 0 ? (
              cell.pendingReview.map((e) => (
                <div key={e.key} title={e.rawState}>
                  {e.label}
                </div>
              ))
            ) : (
              <span className="text-gray-400">0</span>
            )}
          </dd>
        </div>
      </dl>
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
