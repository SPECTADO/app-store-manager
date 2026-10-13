import { Info } from 'lucide-react';
import type { ReactNode } from 'react';
import { Alert } from '@/components/ui/alert';
import { RelativeTime } from '@/components/ui/relative-time';
import { STATS_CARD_TITLE } from '@/lib/domain/stats/labels';
import type { StatsMetricView, StatsView } from '@/lib/domain/stats/present';

function Metric({ metric }: { metric: StatsMetricView }) {
  const { reason } = metric;
  return (
    <div className="space-y-0.5" data-stats-metric={metric.key}>
      <dt className="flex items-center gap-1 text-xs text-gray-500">
        {metric.label}
        <span role="img" aria-label={metric.tooltip} title={metric.tooltip} tabIndex={0} className="cursor-help text-gray-400">
          <Info className="size-3.5" aria-hidden />
        </span>
      </dt>
      <dd className="text-sm">
        <span className={metric.value === 'n/a' ? 'text-gray-400' : 'text-lg font-semibold'}>{metric.value}</span>
        {metric.asOfText ? <span className="ml-2 text-xs text-gray-500">as of {metric.asOfText}</span> : null}
        {metric.daysNote ? <span className="ml-1 text-xs text-gray-500">{metric.daysNote}</span> : null}
        {reason ? (
          <span title={reason.hint} className="ml-2 rounded-full bg-gray-100 px-1.5 py-0.5 text-xs text-gray-700 ring-1 ring-inset ring-gray-200">
            {reason.short}
          </span>
        ) : null}
      </dd>
    </div>
  );
}

export interface StatsCardProps {
  stats: StatsView | null;
  now: number;
  /** needs_setup alert links to this account page (admins only) */
  accountHref?: string | undefined;
  /** the "Refresh stats" control (a client form, injected so the card stays pure) */
  refresh?: ReactNode;
}

function StatusAlert({ stats, accountHref }: { stats: StatsView; accountHref?: string | undefined }) {
  const { reason, hint, status } = stats;
  if (!reason || !hint || status === 'ok') return null;
  if (status === 'needs_setup') {
    return (
      <Alert tone="warning">
        <p>{hint}</p>
        {accountHref ? (
          <p className="mt-1">
            <a href={accountHref} className="text-blue-700 underline">
              Open the account settings
            </a>
          </p>
        ) : null}
      </Alert>
    );
  }
  if (status === 'error') {
    const details = stats.error?.details ?? [];
    return (
      <Alert tone="danger">
        <p>{hint}</p>
        {stats.error && reason !== 'stale' ? <p className="mt-1 text-xs">{stats.error.message}</p> : null}
        {details.length > 0 && reason !== 'stale' ? (
          <ul className="mt-1 list-disc pl-5 text-xs">
            {details.map((d, i) => (
              <li key={i}>{d.detail}</li>
            ))}
          </ul>
        ) : null}
      </Alert>
    );
  }
  return <Alert tone="info">{hint}</Alert>;
}

/** Product-pane card "Usage (last 30 days)" for one store (stats.md §7). Renders nothing when stats are disabled. */
export function StatsCard({ stats, now, accountHref, refresh }: StatsCardProps) {
  if (!stats || !stats.enabled) return null;
  return (
    <section aria-label={STATS_CARD_TITLE} className="space-y-3 rounded-md border border-gray-200 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-gray-900">{STATS_CARD_TITLE}</h3>
        {refresh}
      </div>
      <dl className="grid gap-3 sm:grid-cols-2">
        <Metric metric={stats.downloads} />
        <Metric metric={stats.active} />
      </dl>
      {stats.redownloads !== null ? (
        <p className="text-xs text-gray-600">
          {stats.redownloadsLabel}: {stats.redownloads}
        </p>
      ) : null}
      <StatusAlert stats={stats} accountHref={accountHref} />
      <p className="text-xs text-gray-500">
        {stats.computedAt !== null ? (
          <>
            computed <RelativeTime value={stats.computedAt} now={now} />
          </>
        ) : (
          'not computed yet'
        )}
      </p>
    </section>
  );
}
