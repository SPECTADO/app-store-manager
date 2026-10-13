import { redirect } from 'next/navigation';
import { Alert } from '@/components/ui/alert';
import { AuthCard } from '@/components/users/auth-card';
import { LoginForm } from '@/components/users/login-form';
import { safeNextPath } from '@/components/users/safe-next';
import { getActor } from '@/lib/auth/guards';
import { env } from '@/lib/env';
import { noUsersExist } from '@/lib/services/users';

export const dynamic = 'force-dynamic';

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const { next: rawNext } = await searchParams;
  const next = safeNextPath(Array.isArray(rawNext) ? rawNext[0] : rawNext);
  if (await getActor()) redirect(next);
  const e = env();
  const needsSetup = noUsersExist() && !(e.BOOTSTRAP_ADMIN_EMAIL && e.BOOTSTRAP_ADMIN_PASSWORD);
  return (
    <AuthCard title="Sign in">
      {needsSetup ? (
        <Alert tone="warning">No users exist yet. Set BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD and restart.</Alert>
      ) : null}
      <LoginForm next={next} />
    </AuthCard>
  );
}
