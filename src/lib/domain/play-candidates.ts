import type {
  PlayBundle,
  PlayReleaseNote,
  PlayReleaseSummary,
  PlayStatus,
  PlayTrack,
  PlayTrackKind,
  PlayTrackRelease,
} from '@/lib/stores/google/types';
import { classifyTrack } from './classify-google';
import { compareVersionCodes, maxVersionCode } from './release-stage';

/**
 * Play build picker (screens.md promote form and release wizard): track releases ∪ bundles, labelled from release
 * names and the snapshot's `versionLabels`. Pure.
 */

export interface PlayCandidatePlacement {
  track: string;
  kind: PlayTrackKind;
  status: PlayStatus;
  userFraction: number | null;
}

export interface PlayCandidate {
  versionCode: string;
  /** "3.3.1 (331)"; without a name "versionCode 336 (sha256 1a2b3c4d5e6f…)" or "versionCode 336" */
  label: string;
  name: string | null;
  sha256: string | null;
  /** an app bundle, or an APK (apks.list); a code in both lists counts as a bundle */
  type: 'bundle' | 'apk';
  /** tracks that reference this versionCode, in track order */
  tracks: PlayCandidatePlacement[];
  /** "beta: completed, production: inProgress 20 %" or "not on any track" */
  where: string;
  /** existing release notes of a release that references it (prefill; the planner reuses them too) */
  releaseNotes: PlayReleaseNote[];
}

export interface PlayCandidateInput {
  tracks: readonly PlayTrack[];
  bundles: readonly PlayBundle[];
  /** the APKs of the same edit (design v2-rework §2.4) */
  apks?: readonly PlayBundle[];
  /** optional extra names (e.g. PlayReleaseContext.productionSummaries) */
  productionSummaries?: readonly PlayReleaseSummary[];
}

function placementText(p: PlayCandidatePlacement): string {
  const pct = p.userFraction !== null && (p.status === 'inProgress' || p.status === 'halted') ? ` ${Math.round(p.userFraction * 1000) / 10} %` : '';
  return `${p.track}: ${p.status}${pct}`;
}

/** Newest versionCode first. */
export function playCandidates(input: PlayCandidateInput, versionLabels: Readonly<Record<string, string>> = {}): PlayCandidate[] {
  const releasesByCode = new Map<string, { track: PlayTrack; release: PlayTrackRelease }[]>();
  for (const track of input.tracks) {
    for (const release of track.releases) {
      for (const vc of release.versionCodes) {
        releasesByCode.set(vc, [...(releasesByCode.get(vc) ?? []), { track, release }]);
      }
    }
  }
  const bundleCodes = new Set(input.bundles.map((b) => b.versionCode));
  const sha = new Map([...(input.apks ?? []), ...input.bundles].map((b) => [b.versionCode, b.sha256]));
  const summaryName = (vc: string) =>
    input.productionSummaries?.find((s) => s.versionCodes.includes(vc) && s.releaseName)?.releaseName ?? null;
  const codes = [...new Set([...releasesByCode.keys(), ...sha.keys()])].sort((a, b) => compareVersionCodes(b, a));

  return codes.map((vc): PlayCandidate => {
    const refs = releasesByCode.get(vc) ?? [];
    const name = refs.find((r) => r.release.name)?.release.name ?? summaryName(vc) ?? versionLabels[vc] ?? null;
    const hash = sha.get(vc) ?? null;
    const tracks = refs.map(({ track, release }) => ({
      track: track.track,
      kind: classifyTrack(track.track).kind,
      status: release.status,
      userFraction: release.userFraction,
    }));
    const label = name ? `${name} (${vc})` : hash ? `versionCode ${vc} (sha256 ${hash.slice(0, 12)}…)` : `versionCode ${vc}`;
    return {
      versionCode: vc,
      label,
      name,
      sha256: hash,
      type: bundleCodes.has(vc) || !(input.apks ?? []).some((a) => a.versionCode === vc) ? 'bundle' : 'apk',
      tracks,
      where: tracks.length ? tracks.map(placementText).join(', ') : 'not on any track',
      releaseNotes: refs.find((r) => r.release.releaseNotes.length > 0)?.release.releaseNotes.map((n) => ({ ...n })) ?? [],
    };
  });
}

/** The versionCodes the planner accepts (`PlanContext.candidates`). */
export function candidateVersionCodes(input: Pick<PlayCandidateInput, 'tracks' | 'bundles' | 'apks'>): string[] {
  return playCandidates({ tracks: input.tracks, bundles: input.bundles, apks: input.apks }).map((c) => c.versionCode);
}

const TESTING_KINDS: readonly PlayTrackKind[] = ['internal', 'closed', 'open'];

/** Release wizard default: the newest build on a testing track, else the newest candidate. */
export function defaultReleaseCandidate(candidates: readonly PlayCandidate[]): PlayCandidate | null {
  return candidates.find((c) => c.tracks.some((t) => TESTING_KINDS.includes(t.kind))) ?? candidates[0] ?? null;
}

export type PromoteRefusal = 'not_testing_track' | 'unknown_build';

/**
 * domain-model.md §5.4: target kind ∈ {internal, closed, open}; the versionCode is a candidate. Production is
 * reachable only through the release wizard. Returns null when allowed.
 */
export function allowedPromote(track: string, versionCode: string, candidates: readonly PlayCandidate[]): PromoteRefusal | null {
  if (!TESTING_KINDS.includes(classifyTrack(track).kind)) return 'not_testing_track';
  if (!candidates.some((c) => c.versionCode === versionCode)) return 'unknown_build';
  return null;
}

/** Testing tracks a build can be promoted to (form select), in track order. */
export function promoteTargets(tracks: readonly PlayTrack[]): string[] {
  return tracks.map((t) => t.track).filter((name) => TESTING_KINDS.includes(classifyTrack(name).kind));
}

export type PlaySendIneligible = 'not_newer_than_live' | 'already_rolling_out';

/**
 * One-step send to production (design v2-rework §3.5). The stage guard stays `allowedPlayActions(stage)`;
 * this adds the two build-level reasons. null = eligible.
 */
export function playSendEligibility(
  c: PlayCandidate,
  production: readonly PlayTrackRelease[],
): { reason: PlaySendIneligible; text: string } | null {
  if (production.some((r) => (r.status === 'inProgress' || r.status === 'halted') && r.versionCodes.includes(c.versionCode))) {
    return { reason: 'already_rolling_out', text: `versionCode ${c.versionCode} is already rolling out on production` };
  }
  const liveCodes = production.filter((r) => r.status === 'completed').flatMap((r) => r.versionCodes);
  const live = maxVersionCode(liveCodes);
  if (live !== '' && compareVersionCodes(c.versionCode, live) <= 0) {
    return { reason: 'not_newer_than_live', text: `versionCode ${c.versionCode} is not newer than the live versionCode ${live}` };
  }
  return null;
}
