import { getActor } from '@/lib/auth/guards';
import type { Actor } from '@/lib/domain/types';
import { env } from '@/lib/env';

/**
 * Guards of the two backup route handlers (security.md §15). Route handlers are not server actions, so they get
 * no built-in Origin check: a POST must come from our own origin (BASE_URL's, or the Host the proxy forwards).
 */

export const NO_STORE = { 'Cache-Control': 'no-store' } as const;

export function json(status: number, body: { ok: boolean; message: string }): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

/** The admin actor, or the refusal response (401 signed out, 403 member). */
export async function adminOrRefusal(): Promise<Actor | Response> {
  const actor = await getActor();
  if (!actor) return json(401, { ok: false, message: 'Sign in again' });
  if (actor.role !== 'admin') return json(403, { ok: false, message: 'Admins only' });
  return actor;
}

/** True when the request's Origin is ours. A missing Origin is refused (browsers send it on POST). */
export function sameOrigin(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return false;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  const allowed = new Set([new URL(env().BASE_URL).host]);
  const forwarded = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const direct = req.headers.get('host');
  if (forwarded) allowed.add(forwarded);
  else if (direct) allowed.add(direct);
  return allowed.has(host);
}
