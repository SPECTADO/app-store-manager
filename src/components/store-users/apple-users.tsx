import { Badge } from '@/components/ui/badge';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { RelativeTime } from '@/components/ui/relative-time';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import { APPLE_ROLE_LABELS } from '@/lib/domain/store-users';
import type { AppleAppSummary, AppleTeamInvitation, AppleTeamUser } from '@/lib/stores/apple/types';
import { CancelInvitationDialog, EditAppleUserDialog, InviteAppleUserDialog, RemoveAppleUserDialog } from './apple-user-dialogs';

const roleLabel = (r: string): string => (APPLE_ROLE_LABELS as Record<string, string>)[r] ?? r;

function Access({ u }: { u: Pick<AppleTeamUser, 'allAppsVisible' | 'visibleApps' | 'visibleAppsTruncated'> }) {
  if (u.allAppsVisible) return <span>All apps</span>;
  const names = u.visibleApps.map((a) => a.name ?? a.id);
  return (
    <span>
      {names.length === 0 ? 'No apps' : names.join(', ')}
      {u.visibleAppsTruncated ? ' and more' : ''}
    </span>
  );
}

export interface AppleUsersProps {
  accountId: string;
  users: AppleTeamUser[];
  invitations: AppleTeamInvitation[];
  apps: AppleAppSummary[];
  now: number;
}

export function AppleUsers({ accountId, users, invitations, apps, now }: AppleUsersProps) {
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title="Team members" actions={<InviteAppleUserDialog accountId={accountId} apps={apps} />} />
        {users.length === 0 ? (
          <CardBody>
            <EmptyState title="No users" />
          </CardBody>
        ) : (
          <Table>
            <THead>
              <Tr>
                <Th>User</Th>
                <Th>Roles</Th>
                <Th>Apps</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </Tr>
            </THead>
            <TBody>
              {users.map((u) => (
                <Tr key={u.id}>
                  <Td>
                    {[u.firstName, u.lastName].filter(Boolean).join(' ') || u.username}
                    <div className="text-xs text-gray-500">{u.username}</div>
                  </Td>
                  <Td>
                    <div className="flex flex-wrap gap-1">
                      {u.roles.map((r) => (
                        <Badge key={r} tone={r === 'ACCOUNT_HOLDER' ? 'info' : 'neutral'}>
                          {roleLabel(r)}
                        </Badge>
                      ))}
                    </div>
                  </Td>
                  <Td className="text-xs">
                    <Access u={u} />
                  </Td>
                  <Td>
                    <div className="flex flex-wrap items-start gap-1.5">
                      <EditAppleUserDialog accountId={accountId} user={u} apps={apps} />
                      <RemoveAppleUserDialog accountId={accountId} user={u} />
                    </div>
                  </Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        )}
      </Card>
      <Card>
        <CardHeader title="Pending invitations" />
        {invitations.length === 0 ? (
          <CardBody>
            <p className="text-sm text-gray-600">No pending invitations.</p>
          </CardBody>
        ) : (
          <Table>
            <THead>
              <Tr>
                <Th>Invited</Th>
                <Th>Roles</Th>
                <Th>Expires</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </Tr>
            </THead>
            <TBody>
              {invitations.map((i) => (
                <Tr key={i.id}>
                  <Td>{i.email}</Td>
                  <Td>{i.roles.map(roleLabel).join(', ')}</Td>
                  <Td>{i.expirationDate ? <RelativeTime value={Date.parse(i.expirationDate)} now={now} /> : 'unknown'}</Td>
                  <Td>
                    <CancelInvitationDialog accountId={accountId} invitationId={i.id} email={i.email} />
                  </Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        )}
      </Card>
    </div>
  );
}
