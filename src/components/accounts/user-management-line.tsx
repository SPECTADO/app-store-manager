import Link from 'next/link';
import type { AccountHealth } from '@/lib/domain/types';

export type UserManagementState = 'ready' | 'needs setup' | 'not checked';

/** `health.usersAccess` as a neutral state; it never affects sync health (design v2-rework §6.3). */
export function userManagementState(health: AccountHealth): UserManagementState {
  if (!health.usersAccess) return 'not checked';
  return health.usersAccess.status === 'ok' ? 'ready' : 'needs setup';
}

/** "User management: ready | needs setup | not checked" with a link to the account's users page (built by W10b). */
export function UserManagementLine({ accountId, health }: { accountId: string; health: AccountHealth }) {
  return (
    <div className="text-xs">
      User management: <span className="font-medium">{userManagementState(health)}</span>{' '}
      <Link className="text-blue-700 hover:underline" href={`/admin/accounts/${accountId}/users`}>
        Open
      </Link>
    </div>
  );
}
