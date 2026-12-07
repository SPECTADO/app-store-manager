import type { StatsMetricView, StatsView } from '@/lib/domain/stats/present';

function Line({ metric }: { metric: StatsMetricView }) {
  const { reason } = metric;
  return (
    <div className="flex items-baseline justify-between gap-2 text-sm" data-stats-metric={metric.key}>
      <dt className="min-w-0 text-gray-500" title={metric.tooltip}>
        {metric.label}
      </dt>
      <dd className="shrink-0 text-right" title={metric.title}>
        <span className={metric.value === 'n/a' ? 'text-gray-400' : 'font-medium tabular-nums'}>{metric.value}</span>
        {metric.asOfText ? <span className="ml-1 text-xs text-gray-500">as of {metric.asOfText}</span> : null}
        {metric.daysNote ? <span className="ml-1 text-xs text-gray-500">{metric.daysNote}</span> : null}
        {reason ? (
          <span
            title={reason.hint}
            className="ml-1 inline-flex items-center rounded-full bg-gray-100 px-1.5 py-0.5 text-xs text-gray-700 ring-1 ring-inset ring-gray-200"
          >
            {reason.short}
          </span>
        ) : null}
      </dd>
    </div>
  );
}

/** The two usage numbers of a dashboard cell (stats.md §7). Renders nothing when stats are disabled. */
export function StatsLines({ stats }: { stats: StatsView | null }) {
  if (!stats || !stats.enabled) return null;
  return (
    <dl className="space-y-1" aria-label="Usage stats">
      <Line metric={stats.downloads} />
      <Line metric={stats.active} />
    </dl>
  );
}
