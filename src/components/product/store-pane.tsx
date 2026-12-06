import { ExternalLink } from 'lucide-react';
import Link from 'next/link';
import { ChannelRows } from '@/components/dashboard/channel-rows';
import { entryHref } from '@/components/dashboard/entry-link';
import { entryTitle } from '@/components/dashboard/entry-text';
import { StatsCard } from '@/components/stats/stats-card';
import { RefreshStatsButton } from '@/components/stats/refresh-stats-button';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { buttonClass } from '@/components/ui/button';
import { BucketChip } from '@/components/ui/bucket-chip';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { stageLabel } from '@/lib/domain/dashboard';
import { APPLE_CONSOLE_URL, PLAY_CONSOLE_URL } from '@/lib/services/queries';
import type { ProductAppView } from '@/lib/services/queries';
import { RefreshButton } from './refresh-button';
import { AppSyncAge } from './sync-status';

/** One store pane of the product overview (design v2-rework §1.3): channel rows, attention chips, stage, stats, console link, errors. */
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
  const stage = stageLabel(data?.stage ?? null);
  const attention = (data?.entries ?? []).filter((e) => e.bucket === 'needs_action' || e.bucket === 'rejected');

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
        ) : (
          <div className="space-y-3">
            <ChannelRows productId={productId} channels={data.channels ?? []} />
            {attention.length > 0 ? (
              <ul className="flex flex-wrap gap-1" aria-label="Attention">
                {attention.map((e) => (
                  <li key={e.key}>
                    <Link href={entryHref(productId, store, e)} title={e.hint ?? e.rawState}>
                      <BucketChip bucket={e.bucket} title={e.hint ?? e.rawState} />
                      <span className="sr-only"> {e.label}</span>
                    </Link>
                    <span className="ml-1 text-xs text-gray-600">{entryTitle(e)}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        )}
      </CardBody>
    </Card>
  );
}
