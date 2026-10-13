import Link from 'next/link';
import { DashboardTable } from '@/components/dashboard/dashboard-table';
import { Alert } from '@/components/ui/alert';
import { buttonClass } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { currentTime } from '@/components/ui/relative-time';
import { requireUser } from '@/lib/auth/guards';
import { getDashboard, hasAnyAccount, hasAnyProduct } from '@/lib/services/queries';

export const dynamic = 'force-dynamic';

export default async function DashboardPage({ searchParams }: { searchParams: Promise<{ attention?: string; denied?: string }> }) {
  const actor = await requireUser();
  const sp = await searchParams;
  const attentionOnly = sp.attention === '1';
  const now = currentTime();
  const rows = getDashboard(now, { attentionOnly });
  const empty = !hasAnyProduct();

  return (
    <div className="space-y-4">
      {sp.denied === 'admin' ? <Alert tone="warning">That page is for administrators only.</Alert> : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">Dashboard</h1>
        <div className="flex gap-2">
          <Link href="/" className={buttonClass(attentionOnly ? 'secondary' : 'primary', 'sm')} aria-current={attentionOnly ? undefined : 'page'}>
            All products
          </Link>
          <Link href="/?attention=1" className={buttonClass(attentionOnly ? 'primary' : 'secondary', 'sm')} aria-current={attentionOnly ? 'page' : undefined}>
            Needs attention
          </Link>
          {actor.role === 'admin' ? (
            <Link href="/products/new" className={buttonClass('secondary', 'sm')}>
              New product
            </Link>
          ) : null}
        </div>
      </div>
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
        <EmptyState title="Nothing needs attention" />
      ) : (
        <DashboardTable rows={rows} now={now} />
      )}
    </div>
  );
}
