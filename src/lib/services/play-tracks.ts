import { eq } from 'drizzle-orm';
import { snapshots } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { db } from '@/lib/db';
import { classifyTrack, trackSummaries } from '@/lib/domain/classify-google';
import { playReleaseSlot, unusedOpenTrackRefusal } from '@/lib/domain/channels';
import { type PlayCandidate, allowedPromote, candidateVersionCodes, playCandidates, promoteTargets } from '@/lib/domain/play-candidates';
import { compareVersionCodes, joinReleases } from '@/lib/domain/release-stage';
import type { Actor, ChannelRow, ChannelSlot } from '@/lib/domain/types';
import type { GoogleStore } from '@/lib/stores/google/interface';
import { planTrackUpdate, releaseKey } from '@/lib/stores/google/plan-track-update';
import type { PlayReleaseContext, PlayTrackRelease } from '@/lib/stores/google/types';
import { loadStoreApp, runStoreAction, storeFor } from './common';
import { getPlayJoinLinks } from './play-links';
import type { LoadedStoreApp } from './common';

/**
 * Play tracks services (screens.md §3, domain-model.md §5.4): the promote form context, the planner dry-run shown in
 * the confirmation dialog, the audited promote to a testing track, and the on-demand tester groups.
 */

function googleStoreOf(loaded: LoadedStoreApp): GoogleStore {
  if (loaded.app.store !== 'google') throw new GuardError('This is not a Google Play app');
  return storeFor({ ...loaded, app: { ...loaded.app, store: 'google' } });
}

function snapshotGoogle(storeAppId: string) {
  return db().select().from(snapshots).where(eq(snapshots.storeAppId, storeAppId)).get()?.data?.google ?? null;
}

export interface PromoteContext {
  packageName: string;
  candidates: PlayCandidate[];
  /** testing tracks only (internal, closed, open) */
  targets: string[];
  languages: string[];
}

function toContext(packageName: string, ctx: PlayReleaseContext, labels: Record<string, string>): PromoteContext {
  return {
    packageName,
    candidates: playCandidates({ tracks: ctx.tracks, bundles: ctx.bundles, apks: ctx.apks, productionSummaries: ctx.productionSummaries }, labels),
    targets: promoteTargets(ctx.tracks),
    languages: ctx.languages,
  };
}

/** `?promote=1`: one edit (getReleaseContext) for the build picker and the target selects. */
export async function getPromoteContext(storeAppId: string): Promise<PromoteContext> {
  const loaded = await loadStoreApp(storeAppId);
  const ctx = await googleStoreOf(loaded).getReleaseContext(loaded.app.storeRef);
  return toContext(loaded.app.storeRef, ctx, snapshotGoogle(storeAppId)?.versionLabels ?? {});
}

/** "Release 3.3 (330), halted at 20 %": the dry-run lines of the confirmation dialog. */
export function describeRelease(r: Pick<PlayTrackRelease, 'name' | 'versionCodes' | 'status' | 'userFraction'>): string {
  const codes = [...r.versionCodes].sort((a, b) => Number(a) - Number(b)).join(', ');
  const name = r.name ? `${r.name} (${codes})` : `versionCode ${codes}`;
  const pct = r.userFraction !== null ? ` at ${Math.round(r.userFraction * 1000) / 10} %` : '';
  const status = r.status === 'completed' ? 'live' : r.status === 'inProgress' ? 'rolling out' : r.status;
  return `${name}, ${status}${pct}`;
}

export interface PromoteReview {
  track: string;
  versionCode: string;
  candidate: PlayCandidate;
  /** what will be PUT on the track */
  sent: string[];
  /** releases the commit drops; the user must confirm exactly these (`expectSuperseded`) */
  superseded: string[];
  supersededKeys: string[];
}

export interface PromoteInput {
  storeAppId: string;
  versionCode: string;
  track: string;
  notes?: string;
}

const REFUSALS = {
  not_testing_track: 'Production is only reachable through the release wizard: pick an internal, closed or open track',
  unknown_build: 'This versionCode is not an uploaded build of this app',
} as const;

function notApprovedKeys(storeAppId: string, track: string): string[] {
  const summaries = snapshotGoogle(storeAppId)?.summaries[track];
  if (!summaries || !Array.isArray(summaries)) return [];
  return summaries.filter((s) => s.lifecycle === 'NOT_APPROVED').map(releaseKey);
}

/** Open testing is managed only while it holds a release (fresh tracks, or the snapshot's release summaries). */
function assertTrackManaged(storeAppId: string, ctx: PlayReleaseContext, track: string): void {
  const refusal = unusedOpenTrackRefusal({ tracks: ctx.tracks, summaries: snapshotGoogle(storeAppId)?.summaries ?? {} }, track);
  if (refusal) throw new GuardError(refusal);
}

/** Planner dry-run on a fresh context: which releases are sent and which are superseded. Nothing is written. */
export async function previewPromote(input: PromoteInput): Promise<PromoteReview> {
  const loaded = await loadStoreApp(input.storeAppId);
  const ctx = await googleStoreOf(loaded).getReleaseContext(loaded.app.storeRef);
  const pc = toContext(loaded.app.storeRef, ctx, snapshotGoogle(input.storeAppId)?.versionLabels ?? {});
  const refusal = allowedPromote(input.track, input.versionCode, pc.candidates);
  if (refusal) throw new GuardError(REFUSALS[refusal]);
  assertTrackManaged(input.storeAppId, ctx, input.track);
  const track = ctx.tracks.find((t) => t.track === input.track);
  if (!track) throw new GuardError(`Track ${input.track} does not exist for this app`);
  const plan = planTrackUpdate(
    track.releases,
    {
      track: input.track,
      versionCode: input.versionCode,
      status: 'completed',
      ...(input.notes ? { notes: input.notes } : {}),
      expectSuperseded: [],
    },
    {
      languages: ctx.languages,
      candidates: candidateVersionCodes(ctx),
      knownReleases: ctx.tracks.flatMap((t) => t.releases),
      notApprovedKeys: notApprovedKeys(input.storeAppId, input.track),
      dryRun: true,
    },
  );
  const candidate = pc.candidates.find((c) => c.versionCode === input.versionCode);
  if (!candidate) throw new GuardError(REFUSALS.unknown_build);
  return {
    track: input.track,
    versionCode: input.versionCode,
    candidate,
    sent: plan.releases.map(describeRelease),
    superseded: plan.superseded.map(describeRelease),
    supersededKeys: plan.superseded.map(releaseKey),
  };
}

export interface PromoteCommit extends PromoteInput {
  /** releaseKey()s the user confirmed in the dry-run */
  expectSuperseded: string[];
}

/** Promote a build to a testing track (C1). The planner re-checks `expectSuperseded` against the live track. */
export async function promoteToTrack(actor: Actor, input: PromoteCommit): Promise<void> {
  await runStoreAction({
    actor,
    storeAppId: input.storeAppId,
    store: 'google',
    action: 'google.track.promote',
    target: (l) => `${l.product.name} · Play '${input.track}' ← versionCode ${input.versionCode}`,
    params: {
      track: input.track,
      versionCode: input.versionCode,
      status: 'completed',
      superseded: input.expectSuperseded,
    },
    async check({ loaded, store }) {
      const ctx = await store.getReleaseContext(loaded.app.storeRef);
      const refusal = allowedPromote(input.track, input.versionCode, playCandidates({ tracks: ctx.tracks, bundles: ctx.bundles, apks: ctx.apks }));
      if (refusal) throw new GuardError(REFUSALS[refusal]);
      assertTrackManaged(input.storeAppId, ctx, input.track);
    },
    run: async ({ loaded, store }) =>
      store.promote(loaded.app.storeRef, {
        track: input.track,
        versionCode: input.versionCode,
        status: 'completed',
        ...(input.notes ? { notes: input.notes } : {}),
        expectSuperseded: input.expectSuperseded,
      }),
  });
}

/** Tester Google Groups of a track, read on demand (never cached, never part of the sync). */
export async function getTrackTesters(storeAppId: string, track: string): Promise<{ googleGroups: string[] }> {
  const loaded = await loadStoreApp(storeAppId);
  const known = snapshotGoogle(storeAppId)?.tracks.some((t) => t.track === track);
  if (!known) throw new GuardError('Unknown track for this app');
  return googleStoreOf(loaded).getTrackTesters(loaded.app.storeRef, track);
}

// ── Channels (design v2-rework §4.6) ───────────────────────────────────────────────────────────────────────

export interface PlayChannelListView {
  /** Play rows of `snapshot.channels ?? []`, production excluded: internal, every closed track, open only when used */
  channels: ChannelRow[];
  /** a stored join link per track */
  links: Record<string, string>;
}

/** The Play channels of the last snapshot (no store call). */
export function getPlayChannelList(storeAppId: string): PlayChannelListView {
  const channels = (db().select().from(snapshots).where(eq(snapshots.storeAppId, storeAppId)).get()?.data?.channels ?? []).filter(
    (c) => c.store === 'google' && c.kind !== 'production',
  );
  return { channels, links: getPlayJoinLinks(storeAppId) };
}

export interface PlayChannelRelease {
  slot: ChannelSlot;
  versionCodes: string[];
  /** "completed" | "inProgress" | ... as the Play API reports it */
  status: PlayTrackRelease['status'] | null;
}

export interface PlayChannelView {
  track: string;
  kind: 'internal' | 'closed' | 'open';
  /** newest versionCode first, from a fresh edit joined with the snapshot's release summaries */
  releases: PlayChannelRelease[];
  /** every build the app has (bundles and APKs), for the "Send a build" picker */
  promote: PromoteContext;
  testers: { googleGroups: string[] } | { error: string };
  joinLink: string | null;
}

/** One testing track on a fresh context: its releases with their channel state, the testers' Google Groups, the stored link. */
export async function getPlayChannel(storeAppId: string, track: string): Promise<PlayChannelView> {
  const kind = classifyTrack(track).kind;
  if (kind !== 'internal' && kind !== 'closed' && kind !== 'open') throw new GuardError('Unknown channel for this app');
  const loaded = await loadStoreApp(storeAppId);
  const store = googleStoreOf(loaded);
  const google = snapshotGoogle(storeAppId);
  const [ctx, testers] = await Promise.all([
    store.getReleaseContext(loaded.app.storeRef),
    store.getTrackTesters(loaded.app.storeRef, track).then(
      (t): { googleGroups: string[] } | { error: string } => t,
      (e: unknown) => ({ error: e instanceof Error ? e.message : 'Could not read the tester groups' }),
    ),
  ]);
  assertTrackManaged(storeAppId, ctx, track);
  const labels = google?.versionLabels ?? {};
  const joined = joinReleases(ctx.tracks.find((t) => t.track === track)?.releases ?? [], google ? trackSummaries(google.summaries, track) : null);
  const releases = joined
    .map((j): PlayChannelRelease => {
      const slot = playReleaseSlot(j, labels);
      return { slot: { ...slot, refs: { ...slot.refs, track } }, versionCodes: j.versionCodes, status: j.release?.status ?? null };
    })
    .sort((a, b) => compareVersionCodes(b.slot.build ?? '0', a.slot.build ?? '0'));
  return {
    track,
    kind,
    releases,
    promote: toContext(loaded.app.storeRef, ctx, labels),
    testers,
    joinLink: getPlayJoinLinks(storeAppId)[track] ?? null,
  };
}
