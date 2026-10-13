import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { RelativeTime } from '@/components/ui/relative-time';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import { InviteForm } from '@/components/users/invite-form';
import { UserRowActions } from '@/components/users/user-row-actions';
import { requireAdmin } from '@/lib/auth/guards';
import { listUsers } from '@/lib/services/users';

export const dynamic = 'force-dynamic';

const statusTone = { active: 'success', invited: 'warning', disabled: 'neutral' } as const;

export default async function UsersPage() {
  const actor = await requireAdmin();
  const rows = listUsers();
  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">Users</h1>
      <InviteForm />
      <Card>
        <Table>
          <THead>
            <Tr>
              <Th>Email</Th>
              <Th>Name</Th>
              <Th>Role</Th>
              <Th>Status</Th>
              <Th>Last login</Th>
              <Th>Sessions</Th>
              <Th>Actions</Th>
            </Tr>
          </THead>
          <TBody>
            {rows.map((u) => (
              <Tr key={u.id}>
                <Td>
                  {u.email}
                  {u.id === actor.id ? <span className="ml-1 text-xs text-gray-500">(you)</span> : null}
                </Td>
                <Td>{u.name || '-'}</Td>
                <Td>
                  <Badge tone={u.role === 'admin' ? 'info' : 'neutral'}>{u.role}</Badge>
                </Td>
                <Td>
                  <Badge tone={statusTone[u.status]}>{u.status}</Badge>
                </Td>
                <Td>{u.lastLoginAt ? <RelativeTime value={u.lastLoginAt} /> : 'never'}</Td>
                <Td>{u.activeSessions}</Td>
                <Td>
                  <UserRowActions userId={u.id} email={u.email} role={u.role} status={u.status} isSelf={u.id === actor.id} />
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      </Card>
    </div>
  );
}
