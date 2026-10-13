import { SyncAge } from '@/components/ui/sync-age';
import type { ProductAppView } from '@/lib/services/queries';

/** The sync-age chip of one linked app (sync.md §6), fed from the snapshot row and the account health. */
export function AppSyncAge({ view, now }: { view: ProductAppView; now?: number }) {
  const s = view.snapshot;
  return (
    <SyncAge
      hasSnapshot={s !== null}
      {...(s ? { status: s.status, fetchedAt: s.dataFetchedAt } : {})}
      {...(s?.status === 'error' && s.error ? { errorMessage: s.error.message } : {})}
      deferredUntil={view.accountHealth.deferredUntil ?? null}
      {...(now !== undefined ? { now } : {})}
    />
  );
}
