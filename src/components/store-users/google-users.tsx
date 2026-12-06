import { Badge } from '@/components/ui/badge';
import type { Tone } from '@/components/ui/badge';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { RelativeTime } from '@/components/ui/relative-time';
import { PLAY_APP_PERMISSIONS, PLAY_DEVELOPER_PERMISSIONS } from '@/lib/domain/store-users';
import type { PlayPermissionEntry } from '@/lib/domain/store-users';
import type { PlayDeveloperUser } from '@/lib/stores/google/types';
import { EditPlayUserDialog, GrantDialogs, InvitePlayUserDialog, RemovePlayUserDialog } from './google-user-dialogs';
import type { PlayPackage } from './google-user-dialogs';

const label = (catalogue: readonly PlayPermissionEntry[], value: string): string => catalogue.find((c) => c.value === value)?.label ?? value;

const STATE_TONE: Record<string, Tone> = {
  ACCESS_GRANTED: 'success',
  INVITED: 'info',
  INVITATION_EXPIRED: 'warning',
  ACCESS_EXPIRED: 'warning',
};

export interface GoogleUsersProps {
  accountId: string;
  developerId: string;
  users: PlayDeveloperUser[];
  packages: PlayPackage[];
  /** the account's keyIdentity: the self-lockout guard compares against it */
  serviceAccountEmail: string;
  now: number;
}

export function GoogleUsers({ accountId, developerId, users, packages, serviceAccountEmail, now }: GoogleUsersProps) {
  const linked = new Set(packages.map((p) => p.packageName));
  return (
    <Card>
      <CardHeader
        title={
          <>
            Developer account <span className="font-mono text-xs text-gray-500">{developerId}</span>
          </>
        }
        actions={<InvitePlayUserDialog accountId={accountId} packages={packages} />}
      />
      {users.length === 0 ? (
        <CardBody>
          <EmptyState title="No users" />
        </CardBody>
      ) : (
        <ul className="divide-y divide-gray-100">
          {users.map((u) => {
            const own = u.email.toLowerCase() === serviceAccountEmail.toLowerCase();
            const otherGrants = u.grants.filter((g) => !linked.has(g.packageName));
            return (
              <li key={u.email} className="space-y-3 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="text-sm font-medium">{u.email}</p>
                    <div className="mt-1 flex flex-wrap gap-1">
                      <Badge tone={STATE_TONE[u.accessState] ?? 'neutral'}>{u.accessState}</Badge>
                      {own ? <Badge tone="info">this tool</Badge> : null}
                      {u.partial ? <Badge tone="warning">not manageable through the API</Badge> : null}
                      {u.expirationTime ? (
                        <span className="text-xs text-gray-500">
                          expires <RelativeTime value={Date.parse(u.expirationTime)} now={now} />
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-start gap-1.5">
                    <EditPlayUserDialog accountId={accountId} user={u} serviceAccountEmail={serviceAccountEmail} />
                    <RemovePlayUserDialog accountId={accountId} user={u} serviceAccountEmail={serviceAccountEmail} />
                  </div>
                </div>
                <ul className="list-disc pl-5 text-xs text-gray-700">
                  {u.developerAccountPermissions.length === 0 ? <li>No account permissions</li> : null}
                  {u.developerAccountPermissions.map((p) => (
                    <li key={p}>{label(PLAY_DEVELOPER_PERMISSIONS, p)}</li>
                  ))}
                </ul>
                {packages.length > 0 && !u.partial ? (
                  <div className="space-y-2">
                    {packages.map((p) => {
                      const grant = u.grants.find((g) => g.packageName === p.packageName);
                      return (
                        <div key={p.packageName} className="flex flex-wrap items-start justify-between gap-2 rounded border border-gray-200 p-2">
                          <div className="text-xs">
                            <p className="font-medium">{p.name}</p>
                            <p className="text-gray-600">
                              {grant ? grant.appLevelPermissions.map((v) => label(PLAY_APP_PERMISSIONS, v)).join(', ') : 'No grant'}
                            </p>
                          </div>
                          <GrantDialogs accountId={accountId} user={u} pkg={p} grant={grant} serviceAccountEmail={serviceAccountEmail} />
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                {otherGrants.length > 0 ? (
                  <div className="text-xs text-gray-600">
                    Other apps (read-only):{' '}
                    {otherGrants.map((g) => `${g.packageName || 'draft app'} (${g.appLevelPermissions.length})`).join(', ')}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
