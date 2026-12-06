import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { Card, CardHeader } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import type { AccountHealth, Store } from '@/lib/domain/types';
import { UsersAccessLine } from './access-status';

export interface StoreUsersIndexRow {
  id: string;
  label: string;
  store: Store;
  keyIdentity: string;
  usersAccess: AccountHealth['usersAccess'];
}

/** /admin/store-users: every store account with its user-management status and a link to its users. */
export function StoreUsersIndex({ accounts }: { accounts: StoreUsersIndexRow[] }) {
  return (
    <Card>
      <CardHeader title="Store accounts" />
      {accounts.length === 0 ? (
        <div className="p-4">
          <EmptyState title="No store accounts yet">
            <Link href="/admin/accounts/new" className="text-blue-700 hover:underline">
              Add a store account
            </Link>
          </EmptyState>
        </div>
      ) : (
        <Table>
          <THead>
            <Tr>
              <Th>Account</Th>
              <Th>Store</Th>
              <Th>User management</Th>
              <Th>
                <span className="sr-only">Users</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {accounts.map((a) => (
              <Tr key={a.id}>
                <Td>
                  {a.label}
                  <div className="font-mono text-xs text-gray-500">{a.keyIdentity}</div>
                </Td>
                <Td>
                  <Badge tone="info">{a.store}</Badge>
                </Td>
                <Td>
                  <UsersAccessLine usersAccess={a.usersAccess} />
                </Td>
                <Td>
                  <Link href={`/admin/accounts/${a.id}/users`} className="text-blue-700 hover:underline">
                    Manage users
                  </Link>
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
    </Card>
  );
}
