'use server';

import { redirect } from 'next/navigation';
import { destroyCurrentSession } from '@/lib/auth/session';

/** Deletes the session row, clears the cookie, redirects to /login (security.md §3). Plain `<form action>`. */
export async function logoutAction(): Promise<void> {
  await destroyCurrentSession();
  redirect('/login');
}
