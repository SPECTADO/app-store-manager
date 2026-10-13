import { cache } from 'react';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { sessionCookieName, validateSession } from '@/lib/auth/session';
import type { Actor } from '@/lib/domain/types';

/**
 * DAL guards (security.md §4). Called at the top of every page, layout and server action: layouts alone are not
 * enough because actions are separate POST endpoints. The role always comes from the users row of the validated
 * session, so a demotion applies on the next request.
 */

/** The signed-in actor, or null (memoized per request). */
export const getActor = cache(async (): Promise<Actor | null> => {
  const token = (await cookies()).get(sessionCookieName())?.value;
  return validateSession(token)?.actor ?? null;
});

/** Actor, or redirect('/login'). */
export async function requireUser(): Promise<Actor> {
  const actor = await getActor();
  if (!actor) redirect('/login');
  return actor;
}

/** Admin actor; a member is redirected to '/?denied=admin'. */
export async function requireAdmin(): Promise<Actor> {
  const actor = await requireUser();
  if (actor.role !== 'admin') redirect('/?denied=admin');
  return actor;
}
