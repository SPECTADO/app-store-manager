import Link from 'next/link';
import { AccountForm } from '@/components/accounts/account-form';
import { buttonClass } from '@/components/ui/button';
import { requireAdmin } from '@/lib/auth/guards';
import { env } from '@/lib/env';

export const dynamic = 'force-dynamic';

export default async function NewAccountPage({
  searchParams,
}: {
  searchParams: Promise<{ store?: string | string[] }>;
}) {
  await requireAdmin();
  const raw = (await searchParams).store;
  const store = (Array.isArray(raw) ? raw[0] : raw) === 'google' ? 'google' : 'apple';
  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">Add store account</h1>
      <div className="flex gap-2">
        <Link href="/admin/accounts/new?store=apple" className={buttonClass(store === 'apple' ? 'primary' : 'secondary')}>
          Apple
        </Link>
        <Link href="/admin/accounts/new?store=google" className={buttonClass(store === 'google' ? 'primary' : 'secondary')}>
          Google Play
        </Link>
      </div>
      <AccountForm key={store} store={store} mockMode={env().STORE_MODE === 'mock'} statsEnabled={env().STATS_ENABLED} />
    </div>
  );
}
