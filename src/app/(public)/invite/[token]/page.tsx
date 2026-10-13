import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { AcceptInviteForm } from '@/components/users/accept-invite-form';
import { AuthCard } from '@/components/users/auth-card';
import { inviteSummary } from '@/lib/services/users';

export const dynamic = 'force-dynamic';

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const invite = inviteSummary(token);
  if (!invite) {
    return (
      <AuthCard title="Invite">
        <Alert tone="danger">Link invalid or expired: ask an admin for a new invite.</Alert>
      </AuthCard>
    );
  }
  return (
    <AuthCard title="Set your password">
      <p className="text-sm text-gray-700">
        Account <strong>{invite.email}</strong> <Badge tone={invite.role === 'admin' ? 'info' : 'neutral'}>{invite.role}</Badge>
      </p>
      <AcceptInviteForm token={token} />
    </AuthCard>
  );
}
