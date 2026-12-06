import { StoreUsersIndex } from '@/components/store-users/accounts-index';
import { requireAdmin } from '@/lib/auth/guards';
import { listAccounts } from '@/lib/services/accounts';

export const dynamic = 'force-dynamic';

export default async function StoreUsersIndexPage() {
  await requireAdmin();
  const accounts = listAccounts().map((a) => ({
    id: a.id,
    label: a.label,
    store: a.store,
    keyIdentity: a.keyIdentity,
    usersAccess: a.health.usersAccess,
  }));
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold">Store users</h1>
        <p className="mt-1 text-sm text-gray-600">
          The people of your Apple team and Play developer accounts. Needs a team key with the Admin role (Apple) or an
          Admin service account and the Developer ID (Google).
        </p>
      </div>
      <StoreUsersIndex accounts={accounts} />
    </div>
  );
}
