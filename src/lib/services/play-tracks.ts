import { eq } from 'drizzle-orm';
import { snapshots } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import { db } from '@/lib/db';
import { type PlayCandidate, allowedPromote, candidateVersionCodes, playCandidates, promoteTargets } from '@/lib/domain/play-candidates';
import type { Actor } from '@/lib/domain/types';
import type { GoogleStore } from '@/lib/stores/google/interface';
import { planTrackUpdate, releaseKey } from '@/lib/stores/google/plan-track-update';
import type { PlayReleaseContext, PlayTrackRelease } from '@/lib/stores/google/types';
import { loadStoreApp, runStoreAction, storeFor } from './common';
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
    candidates: playCandidates({ tracks: ctx.tracks, bundles: ctx.bundles, productionSummaries: ctx.productionSummaries }, labels),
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

/** Planner dry-run on a fresh context: which releases are sent and which are superseded. Nothing is written. */
export async function previewPromote(input: PromoteInput): Promise<PromoteReview> {
  const loaded = await loadStoreApp(input.storeAppId);
  const ctx = await googleStoreOf(loaded).getReleaseContext(loaded.app.storeRef);
  const pc = toContext(loaded.app.storeRef, ctx, snapshotGoogle(input.storeAppId)?.versionLabels ?? {});
  const refusal = allowedPromote(input.track, input.versionCode, pc.candidates);
  if (refusal) throw new GuardError(REFUSALS[refusal]);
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
      const refusal = allowedPromote(input.track, input.versionCode, playCandidates({ tracks: ctx.tracks, bundles: ctx.bundles }));
      if (refusal) throw new GuardError(REFUSALS[refusal]);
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
