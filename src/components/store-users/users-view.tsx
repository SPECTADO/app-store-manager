import { SetupHint } from '@/components/ui/setup-hint';
import type { StoreUsersView } from '@/lib/services/store-users';
import { AppleUsers } from './apple-users';
import { GoogleUsers } from './google-users';

/** The users of one store account: the ready view, or the setup hint (never an error) for a weak key. */
export function StoreUsersPanel({
  accountId,
  view,
  serviceAccountEmail,
  now,
}: {
  accountId: string;
  view: StoreUsersView;
  serviceAccountEmail: string;
  now: number;
}) {
  if (view.state === 'setup') return <SetupHint title={view.hint.title} steps={view.hint.steps} />;
  if (view.store === 'apple') {
    return <AppleUsers accountId={accountId} users={view.users} invitations={view.invitations} apps={view.apps} now={now} />;
  }
  return (
    <GoogleUsers
      accountId={accountId}
      developerId={view.developerId}
      users={view.users}
      packages={view.packages}
      serviceAccountEmail={serviceAccountEmail}
      now={now}
    />
  );
}
