import Link from 'next/link';
import { DashboardCards } from '@/components/dashboard/dashboard-cards';
import { DashboardControls } from '@/components/dashboard/dashboard-controls';
import { Alert } from '@/components/ui/alert';
import { buttonClass } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { currentTime } from '@/components/ui/relative-time';
import { requireUser } from '@/lib/auth/guards';
import { parseDashboardQuery } from '@/lib/domain/dashboard';
import { getDashboard, hasAnyAccount, hasAnyProduct } from '@/lib/services/queries';

export const dynamic = 'force-dynamic';

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ attention?: string; store?: string; sort?: string; denied?: string }>;
}) {
  const actor = await requireUser();
  const sp = await searchParams;
  const query = parseDashboardQuery(sp);
  const filtered = query.attentionOnly || query.availability !== 'all';
  const now = currentTime();
  const rows = getDashboard(now, query);
  const empty = !hasAnyProduct();

  return (
    <div className="space-y-4">
      {sp.denied === 'admin' ? <Alert tone="warning">That page is for administrators only.</Alert> : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">Dashboard</h1>
        {actor.role === 'admin' ? (
          <Link href="/products/new" className={buttonClass('secondary', 'sm')}>
            New product
          </Link>
        ) : null}
      </div>
      {empty ? null : <DashboardControls value={query} />}
      {empty ? (
        <EmptyState title="No products yet">
          {actor.role === 'admin' ? (
            <ol className="mx-auto inline-block list-decimal space-y-1 text-left">
              <li className={hasAnyAccount() ? 'line-through' : undefined}>
                <Link href="/admin/accounts/new" className="text-blue-700 hover:underline">
                  Add a store account
                </Link>
              </li>
              <li>
                <Link href="/products/new" className="text-blue-700 hover:underline">
                  Create a product
                </Link>{' '}
                and link its apps
              </li>
            </ol>
          ) : (
            <p>Ask an administrator to add a store account and create a product.</p>
          )}
        </EmptyState>
      ) : rows.length === 0 ? (
        <EmptyState title={query.attentionOnly && query.availability === 'all' ? 'Nothing needs attention' : 'No products match the filter'}>
          {filtered ? (
            <Link href="/" className="text-blue-700 hover:underline">
              Show all products
            </Link>
          ) : null}
        </EmptyState>
      ) : (
        <DashboardCards rows={rows} now={now} />
      )}
    </div>
  );
}
