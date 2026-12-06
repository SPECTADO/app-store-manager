import { Badge } from '@/components/ui/badge';
import type { AccountHealth } from '@/lib/domain/types';

/** Neutral "User management: ready | needs setup | not checked" line (design v2-rework §6.3). Never a sync error. */
export function UsersAccessLine({ usersAccess }: { usersAccess: AccountHealth['usersAccess'] }) {
  if (!usersAccess) return <Badge>not checked</Badge>;
  return usersAccess.status === 'ok' ? <Badge tone="success">ready</Badge> : <Badge tone="warning">needs setup</Badge>;
}
