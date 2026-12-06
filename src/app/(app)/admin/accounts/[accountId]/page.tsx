import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AccountActions } from '@/components/accounts/account-actions';
import { DeveloperIdForm } from '@/components/accounts/developer-id-form';
import { HealthSummary } from '@/components/accounts/health-summary';
import { UserManagementLine } from '@/components/accounts/user-management-line';
import { AccountStatsCard } from '@/components/stats/account-stats-card';
import { BucketForm } from '@/components/stats/bucket-form';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { RelativeTime } from '@/components/ui/relative-time';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import { requireAdmin } from '@/lib/auth/guards';
import { env } from '@/lib/env';
import { getAccount, listAppleAccountApps } from '@/lib/services/accounts';
import { isStoreError, storeErrorMessage } from '@/lib/stores/errors';

export const dynamic = 'force-dynamic';

async function appleApps(accountId: string) {
  try {
    return { apps: await listAppleAccountApps(accountId) };
  } catch (e) {
    return { apps: [], error: isStoreError(e) ? storeErrorMessage(e.toJSON()) : 'Could not load the apps' };
  }
}

export default async function AccountDetailPage({ params }: { params: Promise<{ accountId: string }> }) {
  await requireAdmin();
  const { accountId } = await params;
  const account = getAccount(accountId);
  if (!account) notFound();
  const live = account.store === 'apple' ? await appleApps(account.id) : null;

  return (
    <div className="space-y-6">
      <div>
        <Link href="/admin/accounts" className="text-sm text-blue-700 hover:underline">
          All accounts
        </Link>
        <h1 className="mt-1 text-xl font-semibold">
          {account.label} <Badge tone="info">{account.store}</Badge>
        </h1>
      </div>

      <Card>
        <CardHeader title="Connection" />
        <CardBody className="space-y-3 text-sm">
          <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-[10rem_1fr]">
            <dt className="text-gray-500">{account.store === 'apple' ? 'Key ID' : 'client_email'}</dt>
            <dd className="font-mono text-xs">{account.keyIdentity}</dd>
            {account.issuerId ? (
              <>
                <dt className="text-gray-500">Issuer ID</dt>
                <dd className="font-mono text-xs">{account.issuerId}</dd>
              </>
            ) : null}
            <dt className="text-gray-500">Secret</dt>
            <dd>
              Set <RelativeTime value={account.secretUpdatedAt} />. It cannot be shown again, only replaced.
            </dd>
          </dl>
          <HealthSummary account={account} />
          <UserManagementLine accountId={account.id} health={account.health} />
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Linked apps" />
        <CardBody>
          {account.linkedApps.length === 0 ? (
            <p className="text-sm text-gray-600">No apps linked yet. Link apps in a product&apos;s settings.</p>
          ) : (
            <ul className="space-y-1 text-sm">
              {account.linkedApps.map((a) => (
                <li key={a.id}>
                  <Link className="text-blue-700 hover:underline" href={`/products/${a.productId}/settings`}>
                    {a.productName}
                  </Link>{' '}
                  : {a.name} <span className="font-mono text-xs text-gray-600">{a.storeRef}</span>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>

      {live ? (
        <Card>
          <CardHeader title="Apps in App Store Connect" />
          <CardBody>
            {live.error ? (
              <Alert tone="danger">{live.error}</Alert>
            ) : (
              <Table>
                <THead>
                  <Tr>
                    <Th>Name</Th>
                    <Th>Bundle ID</Th>
                    <Th>SKU</Th>
                  </Tr>
                </THead>
                <TBody>
                  {live.apps.map((a) => (
                    <Tr key={a.id}>
                      <Td>{a.name}</Td>
                      <Td className="font-mono text-xs">{a.bundleId}</Td>
                      <Td className="font-mono text-xs">{a.sku}</Td>
                    </Tr>
                  ))}
                </TBody>
              </Table>
            )}
          </CardBody>
        </Card>
      ) : null}

      {account.store === 'google' ? (
        <Card>
          <CardHeader title="Developer ID" />
          <CardBody>
            <DeveloperIdForm accountId={account.id} developerId={account.developerId ?? null} />
          </CardBody>
        </Card>
      ) : null}

      {env().STATS_ENABLED ? (
        <AccountStatsCard
          store={account.store}
          bucketForm={<BucketForm accountId={account.id} gcsBucketId={account.gcsBucketId ?? null} />}
        />
      ) : null}

      <AccountActions
        accountId={account.id}
        store={account.store}
        label={account.label}
        keyIdentity={account.keyIdentity}
        linkedAppCount={account.linkedApps.length}
      />
    </div>
  );
}
