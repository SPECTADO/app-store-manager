import Link from 'next/link';
import { AuditFilters } from '@/components/audit/audit-filters';
import { AuditTable } from '@/components/audit/audit-table';
import { buttonClass } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { currentTime } from '@/components/ui/relative-time';
import { requireUser } from '@/lib/auth/guards';
import { auditFilterOptions, parseAuditFilter, queryAudit } from '@/lib/services/audit-queries';

export const dynamic = 'force-dynamic';

export default async function AuditPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const user = await requireUser();
  const filter = parseAuditFilter(await searchParams);
  const { rows, nextBefore } = queryAudit(filter, user);
  const base = new URLSearchParams();
  for (const key of ['product', 'user', 'prefix', 'outcome'] as const) {
    const v = filter[key];
    if (v) base.set(key, v);
  }
  const olderQuery = new URLSearchParams(base);
  if (nextBefore !== null) olderQuery.set('before', String(nextBefore));
  const filtered = Boolean(filter.product || filter.user || filter.prefix || filter.outcome);
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">Audit log</h1>
      <Card className="p-4">
        <AuditFilters filter={filter} options={auditFilterOptions(user)} />
      </Card>
      {rows.length === 0 ? (
        <EmptyState title={filtered || filter.before ? 'No entries match' : 'Nothing recorded yet'}>
          {filtered || filter.before ? 'Change or reset the filters.' : 'Every change made through Store Manager is listed here.'}
        </EmptyState>
      ) : (
        <Card>
          <AuditTable rows={rows} now={currentTime()} />
        </Card>
      )}
      <div className="flex items-center gap-3">
        {filter.before ? (
          <Link href={filtered ? `/audit?${base}` : '/audit'} className={buttonClass('secondary')}>
            Newest
          </Link>
        ) : null}
        {nextBefore !== null ? (
          <Link href={`/audit?${olderQuery}`} className={buttonClass('secondary')}>
            Older entries
          </Link>
        ) : null}
      </div>
    </div>
  );
}
