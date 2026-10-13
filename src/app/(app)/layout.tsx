import type { ReactNode } from 'react';
import { AppShell } from '@/components/shell/app-shell';
import { requireUser } from '@/lib/auth/guards';
import { env } from '@/lib/env';

// Every request re-validates the session (security.md §4); nothing here may be statically rendered.
export const dynamic = 'force-dynamic';

export default async function AppLayout({ children }: { children: ReactNode }) {
  const user = await requireUser();
  return (
    <AppShell user={user} mode={env().STORE_MODE}>
      {children}
    </AppShell>
  );
}
