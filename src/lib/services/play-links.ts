import { and, eq } from 'drizzle-orm';
import { playJoinLinks, snapshots, storeApps } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { recordAudit } from '@/lib/audit/audit';
import { db } from '@/lib/db';
import { classifyTrack } from '@/lib/domain/classify-google';
import type { Actor } from '@/lib/domain/types';
import { assertAdmin } from './common';

/**
 * Stored Play join links (design v2-rework §4.6). The Play API exposes no opt-in URL, so an admin pastes it and
 * every user copies it. DB-only: no store call, so it is audited with `recordAudit`, not `runStoreAction`.
 */

export const PLAY_LINK_MAX = 500;
const PLAY_LINK_HOST = 'play.google.com';

/** track → url of one app. */
export function getPlayJoinLinks(storeAppId: string): Record<string, string> {
  const rows = db().select().from(playJoinLinks).where(eq(playJoinLinks.storeAppId, storeAppId)).all();
  return Object.fromEntries(rows.map((r) => [r.track, r.url]));
}

/** A valid stored link: https, host play.google.com, at most 500 characters. Returns the trimmed URL or an error text. */
export function validatePlayJoinLink(raw: string): { ok: true; url: string } | { ok: false; message: string } {
  const url = raw.trim();
  if (url.length === 0 || url.length > PLAY_LINK_MAX) return { ok: false, message: `The link must be 1 to ${PLAY_LINK_MAX} characters` };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, message: 'Enter a valid link' };
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== PLAY_LINK_HOST) {
    return { ok: false, message: `The link must be an https://${PLAY_LINK_HOST}/ address` };
  }
  return { ok: true, url };
}

/** Set (url) or delete (null) the join link of a managed track: not production, not a form-factor track, present in the last snapshot. */
export async function setPlayJoinLink(actor: Actor, input: { storeAppId: string; track: string; url: string | null }): Promise<void> {
  assertAdmin(actor);
  const app = db().select().from(storeApps).where(eq(storeApps.id, input.storeAppId)).get();
  if (!app || app.store !== 'google') throw new GuardError('This is not a Google Play app');
  const kind = classifyTrack(input.track).kind;
  if (kind === 'production' || kind === 'form_factor') throw new GuardError('Join links exist for testing tracks only');
  const known = db().select().from(snapshots).where(eq(snapshots.storeAppId, app.id)).get()?.data?.google?.tracks.some((t) => t.track === input.track);
  if (!known) throw new GuardError('Unknown track for this app');
  let url: string | null = null;
  if (input.url !== null) {
    const checked = validatePlayJoinLink(input.url);
    if (!checked.ok) throw new GuardError(checked.message);
    url = checked.url;
  }
  if (url === null) {
    db()
      .delete(playJoinLinks)
      .where(and(eq(playJoinLinks.storeAppId, app.id), eq(playJoinLinks.track, input.track)))
      .run();
  } else {
    db()
      .insert(playJoinLinks)
      .values({ storeAppId: app.id, track: input.track, url, updatedById: actor.id, updatedAt: new Date() })
      .onConflictDoUpdate({ target: [playJoinLinks.storeAppId, playJoinLinks.track], set: { url, updatedById: actor.id, updatedAt: new Date() } })
      .run();
  }
  recordAudit(
    {
      actor,
      action: 'google.link.set',
      target: `${app.name} · Play '${input.track}' join link ${url === null ? 'removed' : 'set'}`,
      store: 'google',
      productId: app.productId,
      storeAppId: app.id,
      storeAccountId: app.storeAccountId,
      params: { track: input.track, cleared: url === null },
    },
    { outcome: 'ok' },
  );
}
