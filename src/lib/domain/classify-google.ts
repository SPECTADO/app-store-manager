import type {
  GoogleAppState,
  PlayReleaseSummary,
  PlaySummaries,
  PlayTrack,
  PlayTrackKind,
} from '@/lib/stores/google/types';
import type { ClassifyContext } from './classify-apple';
import { googleChannels } from './channels';
import { finalizeEntries } from './dashboard';
import { compareVersionCodes, derivePlayStage, joinReleases, playPhase, playRawState, type JoinedRelease } from './release-stage';
import { SNAPSHOT_SCHEMA, type Bucket, type LiveRole, type SnapshotEntry, type StoreSnapshot } from './types';

/** Google Play classification (domain-model.md §4, exact). Pure. */

export type TrackAudience = 'live' | 'public_testing' | 'private_testing';

/** §4.1. `qa` and `internal` are both internal (which one the API returns is UNCONFIRMED). */
export function classifyTrack(name: string): { kind: PlayTrackKind; audience: TrackAudience | null } {
  if (name === 'production') return { kind: 'production', audience: 'live' };
  if (name === 'beta') return { kind: 'open', audience: 'public_testing' };
  if (name === 'qa' || name === 'internal') return { kind: 'internal', audience: 'private_testing' };
  if (name.includes(':')) return { kind: 'form_factor', audience: null }; // e.g. wear:production, read-only in v1
  return { kind: 'closed', audience: 'private_testing' };
}

/** Summaries of a track, or null when the call failed / was not made. */
export function trackSummaries(summaries: PlaySummaries, track: string): PlayReleaseSummary[] | null {
  const s = summaries[track];
  return Array.isArray(s) ? s : null;
}

/** false when any `releases.list` failed (only R.status is used for that track). */
export function reviewStateKnown(summaries: PlaySummaries): boolean {
  return Object.values(summaries).every((s) => Array.isArray(s));
}

// ── versionLabels (carried forward between snapshots) ──────────────────────────────────────────────────────

export const VERSION_LABELS_CAP = 200;

/**
 * versionCode → last seen release name. Starts from the previous map, current names win; capped at the 200
 * highest versionCodes so labels survive after a track moves on.
 */
export function mergeVersionLabels(
  prev: Readonly<Record<string, string>>,
  tracks: readonly PlayTrack[],
  summaries: PlaySummaries,
): Record<string, string> {
  const merged: Record<string, string> = { ...prev };
  for (const s of Object.values(summaries)) {
    if (!Array.isArray(s)) continue;
    for (const r of s) if (r.releaseName) for (const vc of r.versionCodes) merged[vc] = r.releaseName;
  }
  for (const t of tracks) for (const r of t.releases) if (r.name) for (const vc of r.versionCodes) merged[vc] = r.name;
  const keep = Object.keys(merged).sort(compareVersionCodes).slice(-VERSION_LABELS_CAP);
  return Object.fromEntries(keep.map((vc) => [vc, merged[vc] ?? '']));
}

/** `R.name ?? S.releaseName ?? versionLabels[maxVC]`, or null. */
export function releaseName(j: JoinedRelease, labels: Readonly<Record<string, string>>): string | null {
  return j.release?.name ?? j.summary?.releaseName ?? labels[j.maxVersionCode] ?? null;
}

/** Display label: the name (or "build <maxVC>") followed by "(<maxVC>)". */
export function releaseLabel(j: JoinedRelease, labels: Readonly<Record<string, string>>): string {
  return `${releaseName(j, labels) ?? `build ${j.maxVersionCode}`} (${j.maxVersionCode})`;
}

// ── §4.2 release → bucket ──────────────────────────────────────────────────────────────────────────────────

interface Placement {
  bucket: Bucket | 'draft';
  liveRole?: LiveRole;
  hint?: string;
  staged?: boolean;
}

/** The entries (one or two) a joined release produces on a track of the given audience. */
export function placeRelease(j: JoinedRelease, audience: TrackAudience): Placement[] {
  const production = audience === 'live';
  switch (playPhase(j)) {
    case 'draft':
      return [{ bucket: 'draft' }];
    case 'not_sent':
      return [{ bucket: 'needs_action', hint: 'Send for review in Play Console' }];
    case 'in_review':
      return [{ bucket: 'pending_review' }];
    case 'approved_unpublished':
      return [{ bucket: 'needs_action', hint: 'Approved, awaiting manual publish in Play Console' }];
    case 'not_approved':
      return [{ bucket: 'rejected', hint: 'Rejected in review; see Play Console' }];
    case 'completed':
      return [production ? { bucket: 'live', liveRole: 'current' } : { bucket: audience }];
    case 'inProgress':
      return [production ? { bucket: 'live', liveRole: 'rolling_out', staged: true } : { bucket: audience }];
    case 'halted':
      return production
        ? [
            { bucket: 'live', liveRole: 'rolling_out', staged: true },
            { bucket: 'needs_action', hint: 'Rollout halted', staged: true },
          ]
        : [{ bucket: 'needs_action', hint: 'Release halted' }];
    case 'unknown':
      return [{ bucket: 'needs_action', hint: `Unknown state ${playRawState(j) || 'UNSPECIFIED'}` }];
  }
}

function entryFor(track: string, j: JoinedRelease, p: Placement, labels: Readonly<Record<string, string>>): SnapshotEntry {
  const e: SnapshotEntry = {
    bucket: p.bucket,
    key: `play:${track}:${j.maxVersionCode}`,
    label: releaseLabel(j, labels),
    version: releaseName(j, labels),
    build: j.maxVersionCode || null,
    rawState: playRawState(j),
    channel: track,
    refs: { track, versionCodes: [...j.versionCodes] },
  };
  if (p.liveRole) e.liveRole = p.liveRole;
  if (p.hint) e.hint = p.hint;
  const status = j.release?.status;
  if (p.staged && (status === 'inProgress' || status === 'halted')) {
    e.rollout = { kind: 'staged', status, fraction: j.release?.userFraction ?? null };
  }
  return e;
}

/** Track names to classify: every listed track plus tracks seen only in summaries (e.g. a release in review). */
export function trackNames(tracks: readonly PlayTrack[], summaries: PlaySummaries): string[] {
  const names = tracks.map((t) => t.track);
  for (const name of Object.keys(summaries)) if (!names.includes(name)) names.push(name);
  return names;
}

export function googleEntries(
  state: Pick<GoogleAppState, 'tracks' | 'summaries'>,
  labels: Readonly<Record<string, string>>,
): SnapshotEntry[] {
  const out: SnapshotEntry[] = [];
  for (const track of trackNames(state.tracks, state.summaries)) {
    const { audience } = classifyTrack(track);
    if (!audience) continue;
    const releases = state.tracks.find((t) => t.track === track)?.releases ?? [];
    // Per track, only the release with the highest max(versionCode) per bucket (and live role) is emitted.
    const best = new Map<string, { vc: string; entry: SnapshotEntry }>();
    for (const j of joinReleases(releases, trackSummaries(state.summaries, track))) {
      for (const p of placeRelease(j, audience)) {
        const slot = `${p.bucket}:${p.liveRole ?? ''}`;
        const cur = best.get(slot);
        if (!cur || compareVersionCodes(j.maxVersionCode, cur.vc) > 0) {
          best.set(slot, { vc: j.maxVersionCode, entry: entryFor(track, j, p, labels) });
        }
      }
    }
    out.push(...[...best.values()].map((b) => b.entry));
  }
  return finalizeEntries(out);
}

// ── Snapshot ───────────────────────────────────────────────────────────────────────────────────────────────

export function classifyGoogle(state: GoogleAppState, ctx: ClassifyContext): StoreSnapshot {
  const versionLabels = mergeVersionLabels(ctx.prev?.google?.versionLabels ?? {}, state.tracks, state.summaries);
  const production = state.tracks.find((t) => t.track === 'production');
  const { stage } = derivePlayStage({
    releases: production?.releases ?? [],
    summaries: trackSummaries(state.summaries, 'production'),
  });
  return {
    schema: SNAPSHOT_SCHEMA,
    store: 'google',
    storeAppId: ctx.app.id,
    appRef: state.packageName,
    fetchedAt: new Date(ctx.now).toISOString(),
    durationMs: ctx.durationMs ?? 0,
    entries: googleEntries(state, versionLabels),
    stage: { google: stage },
    google: {
      tracks: state.tracks,
      summaries: state.summaries,
      reviewStateKnown: reviewStateKnown(state.summaries),
      versionLabels,
    },
    channels: googleChannels(state, versionLabels),
  };
}

/** Sync infers `managedPublishing='on'` (when it was 'unknown') from an APPROVED_NOT_PUBLISHED release. */
export function sawApprovedNotPublished(snapshot: Pick<StoreSnapshot, 'google'>): boolean {
  const summaries = snapshot.google?.summaries ?? {};
  return Object.values(summaries).some((s) => Array.isArray(s) && s.some((r) => r.lifecycle === 'APPROVED_NOT_PUBLISHED'));
}
