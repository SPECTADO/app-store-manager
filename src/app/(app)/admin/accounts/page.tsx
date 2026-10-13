import Link from 'next/link';
import { HealthSummary } from '@/components/accounts/health-summary';
import { Badge } from '@/components/ui/badge';
import { buttonClass } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import { requireAdmin } from '@/lib/auth/guards';
import { listAccounts } from '@/lib/services/accounts';

export const dynamic = 'force-dynamic';

export default async function AccountsPage() {
  await requireAdmin();
  const accounts = listAccounts();
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Store accounts</h1>
        <Link href="/admin/accounts/new" className={buttonClass('primary')}>
          Add account
        </Link>
      </div>
      {accounts.length === 0 ? (
        <EmptyState title="No store accounts yet">Add an Apple or Google Play account to start linking apps.</EmptyState>
      ) : (
        <Card>
          <Table>
            <THead>
              <Tr>
                <Th>Label</Th>
                <Th>Store</Th>
                <Th>Key ID / client_email</Th>
                <Th>Issuer ID</Th>
                <Th>Linked apps</Th>
                <Th>Health</Th>
              </Tr>
            </THead>
            <TBody>
              {accounts.map((a) => (
                <Tr key={a.id}>
                  <Td>
                    <Link className="font-medium text-blue-700 hover:underline" href={`/admin/accounts/${a.id}`}>
                      {a.label}
                    </Link>
                  </Td>
                  <Td>
                    <Badge tone="info">{a.store}</Badge>
                  </Td>
                  <Td className="font-mono text-xs">{a.keyIdentity}</Td>
                  <Td className="font-mono text-xs">{a.issuerId ?? '-'}</Td>
                  <Td>{a.linkedApps.length}</Td>
                  <Td>
                    <HealthSummary account={a} />
                  </Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
