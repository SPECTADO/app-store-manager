import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { BucketChip } from '@/components/ui/bucket-chip';
import { ChannelStateBadge } from '@/components/ui/channel-state-badge';
import { StatsLines } from '@/components/stats/stats-lines';
import { SyncAge } from '@/components/ui/sync-age';
import type { DashboardCell } from '@/lib/domain/dashboard';
import type { ChannelSlot } from '@/lib/domain/types';
import { ChannelRows, slotLabel } from './channel-rows';
import { entryHref } from './entry-link';

export interface StoreCellProps {
  label: string;
  cell: DashboardCell | null;
  productId: string;
  now: number;
}

function SlotLine({ term, slot, note }: { term: string; slot: ChannelSlot | null; note?: string }) {
  return (
    <div className="flex items-baseline gap-2 text-sm">
      <dt className="w-20 shrink-0 text-gray-500">{term}</dt>
      <dd className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
        {slot ? (
          <>
            <span className="text-gray-800">{slotLabel(slot) ?? '-'}</span>
            <ChannelStateBadge state={slot.state} quiet={slot.quiet === true} title={slot.rawState} />
            {note ? <span className="truncate text-xs text-gray-500">{note}</span> : null}
          </>
        ) : (
          <span className="text-gray-400">-</span>
        )}
      </dd>
    </div>
  );
}

/**
 * One store section of a dashboard card (screens.md §7.3): availability, production and newest test version,
 * stats, attention chips and sync age; the full channel rows fold away under "Channels".
 */
export function StoreCell({ label, cell, productId, now }: StoreCellProps) {
  if (!cell) {
    return (
      <section className="space-y-1 p-3" aria-label={label}>
        <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">{label}</h3>
        <span className="text-sm text-gray-400">Not linked</span>
      </section>
    );
  }
  const s = cell.snapshot;
  const attention = [...cell.needsAction, ...cell.rejected];
  return (
    <section className="space-y-2 p-3" aria-label={label}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">{label}</h3>
        {cell.inStore ? <Badge tone="success">In store</Badge> : <Badge tone="neutral">Not in store</Badge>}
      </div>
      <dl className="space-y-1">
        <SlotLine term="Production" slot={cell.production} />
        <SlotLine term="Testing" slot={cell.latestTest?.slot ?? null} {...(cell.latestTest ? { note: cell.latestTest.channel } : {})} />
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
      <details className="group text-sm">
        <summary className="cursor-pointer select-none text-xs text-gray-500 hover:text-gray-700">
          Channels ({cell.channels.length})
        </summary>
        <div className="mt-1">
          <ChannelRows productId={productId} channels={cell.channels} />
        </div>
      </details>
      <SyncAge
        hasSnapshot={s !== null}
        {...(s ? { status: s.status, fetchedAt: s.dataFetchedAt } : {})}
        {...(s?.status === 'error' && s.error ? { errorMessage: s.error.message } : {})}
        deferredUntil={cell.freshness.kind === 'deferred' ? cell.freshness.until : null}
        now={now}
      />
    </section>
  );
}
