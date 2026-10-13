import { db } from '@/lib/db';

// Liveness for the Docker HEALTHCHECK (screens.md §3): the DB answers `select 1`; no auth, no details, and no
// dependency on the scheduler.
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'no-store' };

export function GET(): Response {
  try {
    db().$client.prepare('select 1').get();
    return Response.json({ ok: true }, { headers });
  } catch {
    return Response.json({ ok: false }, { status: 503, headers });
  }
}
