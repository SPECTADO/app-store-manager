import { ExternalLink } from 'lucide-react';
import Link from 'next/link';
import { entryTitle } from '@/components/dashboard/entry-text';
import { StatsCard } from '@/components/stats/stats-card';
import { RefreshStatsButton } from '@/components/stats/refresh-stats-button';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { buttonClass } from '@/components/ui/button';
import { BucketChip } from '@/components/ui/bucket-chip';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { RelativeTime } from '@/components/ui/relative-time';
import { groupEntriesByBucket, stageLabel } from '@/lib/domain/dashboard';
import { APPLE_CONSOLE_URL, PLAY_CONSOLE_URL } from '@/lib/services/queries';
import type { ProductAppView } from '@/lib/services/queries';
import { RefreshButton } from './refresh-button';
import { AppSyncAge } from './sync-status';

/** One store pane of the product overview (screens.md §3): entries by bucket incl. drafts, stage, links, errors. */
export function StorePane({
  productId,
  view,
  now,
  isAdmin = false,
}: {
  productId: string;
  view: ProductAppView;
  now: number;
  /** admins get a link to the account page from a "setup needed" stats alert */
  isAdmin?: boolean;
}) {
  const { app, snapshot } = view;
  const data = snapshot?.data ?? null;
  const store = app.store;
  const base = `/products/${productId}`;
  const stage = stageLabel(data?.stage ?? null);
  const groups = groupEntriesByBucket(data?.entries ?? []);

  return (
    <Card>
      <CardHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            {store === 'apple' ? 'Apple' : 'Google Play'}
            <span className="font-normal text-gray-600">{app.name}</span>
            {store === 'apple' && app.bundleId ? <span className="font-mono text-xs font-normal text-gray-500">{app.bundleId}</span> : null}
          </span>
        }
        actions={<RefreshButton storeAppId={app.id} />}
      />
      <CardBody className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <AppSyncAge view={view} now={now} />
          {stage ? <Badge tone="info">{stage}</Badge> : null}
          <span className="text-xs text-gray-500">via {view.accountLabel}</span>
        </div>
        {snapshot?.status === 'error' && snapshot.error ? (
          <Alert tone="danger">
            <p>Last sync failed: {snapshot.error.message}</p>
            {snapshot.error.details.length > 0 ? (
              <ul className="mt-1 list-disc pl-5 text-xs">
                {snapshot.error.details.map((d, i) => (
                  <li key={i}>{d.detail}</li>
                ))}
              </ul>
            ) : null}
            {data ? <p className="mt-1 text-xs">The data below is from the last successful sync.</p> : null}
          </Alert>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Link href={`${base}/release/${store}`} className={buttonClass('primary', 'sm')}>
            Open release wizard
          </Link>
          <Link href={`${base}/${store}`} className={buttonClass('secondary', 'sm')}>
            {store === 'apple' ? 'Open TestFlight' : 'Open tracks'}
          </Link>
          <a
            href={store === 'apple' ? APPLE_CONSOLE_URL(app.storeRef) : PLAY_CONSOLE_URL}
            target="_blank"
            rel="noreferrer noopener"
            className={buttonClass('ghost', 'sm')}
          >
            {store === 'apple' ? 'App Store Connect' : 'Play Console'}
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </div>
        <StatsCard
          stats={view.stats}
          now={now}
          accountHref={isAdmin ? `/admin/accounts/${app.storeAccountId}` : undefined}
          refresh={<RefreshStatsButton storeAppId={app.id} />}
        />
        {!snapshot ? (
          <p className="text-sm text-gray-500">Waiting for the first sync. Use Refresh now to read the store.</p>
        ) : !data ? (
          <p className="text-sm text-gray-500">No data yet.</p>
        ) : groups.length === 0 ? (
          <p className="text-sm text-gray-500">Nothing to show: no versions, builds or releases found.</p>
        ) : (
          <div className="space-y-4">
            {groups.map(({ bucket, entries }) => (
              <section key={bucket} aria-label={bucket}>
                <h3 className="mb-1">
                  <BucketChip bucket={bucket} count={entries.length} />
                </h3>
                <ul className="divide-y divide-gray-100 rounded-md border border-gray-200">
                  {entries.map((e) => (
                    <li key={e.key} className="px-3 py-2 text-sm" title={`Store state: ${e.rawState}`}>
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="font-medium">{entryTitle(e)}</span>
                        <span className="flex items-center gap-2 text-xs text-gray-500">
                          {e.channel ? <span>{e.channel}</span> : null}
                          <code className="rounded bg-gray-100 px-1">{e.rawState}</code>
                          {e.since ? <RelativeTime value={e.since} now={now} /> : null}
                        </span>
                      </div>
                      {e.hint ? <p className="mt-0.5 text-xs text-gray-600">{e.hint}</p> : null}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </CardBody>
    </Card>
  );
}
