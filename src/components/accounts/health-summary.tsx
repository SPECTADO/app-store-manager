import { Badge } from '@/components/ui/badge';
import { RelativeTime } from '@/components/ui/relative-time';
import type { AccountView } from '@/lib/services/accounts';

/** Health of one account: last ok, last error, Apple rate budget, deferral and projected hourly use. */
export function HealthSummary({ account }: { account: AccountView }) {
  const now = account.asOf;
  const { health, projectedHourly } = account;
  const deferred = health.deferredUntil && health.deferredUntil > now;
  return (
    <div className="space-y-1 text-xs">
      <div>
        {health.lastOkAt ? (
          <>
            Last ok <RelativeTime value={health.lastOkAt} now={now} />
          </>
        ) : (
          <span className="text-gray-500">Never synced</span>
        )}
      </div>
      {health.lastError ? (
        <div className="text-red-700">
          <Badge tone="danger">{health.lastError.kind}</Badge> {health.lastError.message}
        </div>
      ) : null}
      {health.rateLimit ? (
        <div>
          Rate limit: {health.rateLimit.remaining} / {health.rateLimit.limit} remaining
        </div>
      ) : null}
      {deferred && health.deferredUntil ? (
        <div className="text-amber-800">
          Deferred until <RelativeTime value={health.deferredUntil} now={now} />
        </div>
      ) : null}
      {projectedHourly ? (
        <div className={projectedHourly.percent > 80 ? 'text-amber-800' : undefined}>
          Projected use: {projectedHourly.calls} calls/h ({projectedHourly.percent} %)
        </div>
      ) : null}
    </div>
  );
}
