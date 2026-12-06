import Link from 'next/link';
import { notFound } from 'next/navigation';
import { StoreUsersPanel } from '@/components/store-users/users-view';
import { UsersAccessLine } from '@/components/store-users/access-status';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { currentTime } from '@/components/ui/relative-time';
import { requireAdmin } from '@/lib/auth/guards';
import { getAccount } from '@/lib/services/accounts';
import { getStoreUsers } from '@/lib/services/store-users';
import type { StoreUsersView } from '@/lib/services/store-users';
import { isStoreError, storeErrorMessage } from '@/lib/stores/errors';

export const dynamic = 'force-dynamic';

async function load(accountId: string): Promise<{ view: StoreUsersView } | { error: string }> {
  try {
    return { view: await getStoreUsers(accountId) };
  } catch (e) {
    return { error: isStoreError(e) ? storeErrorMessage(e.toJSON()) : 'Could not load the users' };
  }
}

export default async function AccountUsersPage({ params }: { params: Promise<{ accountId: string }> }) {
  await requireAdmin();
  const { accountId } = await params;
  const account = getAccount(accountId);
  if (!account) notFound();
  const result = await load(account.id);
  // The read above wrote usersAccess; show the fresh value.
  const usersAccess = getAccount(accountId)?.health.usersAccess;
  return (
    <div className="space-y-6">
      <div>
        <Link href="/admin/store-users" className="text-sm text-blue-700 hover:underline">
          All store users
        </Link>
        <h1 className="mt-1 text-xl font-semibold">
          {account.label} <Badge tone="info">{account.store}</Badge>
        </h1>
        <p className="mt-1 text-sm text-gray-600">
          User management: <UsersAccessLine usersAccess={usersAccess} />{' '}
          <Link href={`/admin/accounts/${account.id}`} className="text-blue-700 hover:underline">
            Account page
          </Link>
        </p>
      </div>
      {'error' in result ? (
        <Alert tone="danger">{result.error}</Alert>
      ) : (
        <StoreUsersPanel accountId={account.id} view={result.view} serviceAccountEmail={account.keyIdentity} now={currentTime()} />
      )}
    </div>
  );
}
