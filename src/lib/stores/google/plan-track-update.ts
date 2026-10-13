import { StoreError } from '@/lib/stores/errors';
import type { PlayReleaseNote, PlayTrackRelease, PromoteInput, RolloutInput } from './types';

/**
 * planTrackUpdate (store-adapter.md §2.2), pure. The one place to change after the live replace-vs-merge PUT probe.
 * Bodies always carry the full intended state of the track, which is safe under both replace and merge semantics.
 */

export interface TrackPlan {
  /** the `releases` of the PUT body */
  releases: PlayTrackRelease[];
  /** pending releases this change drops (draft / inProgress / halted / NOT_APPROVED); must be confirmed */
  superseded: PlayTrackRelease[];
  /** live `completed` releases a full rollout replaces ("Replaces live X"); not part of expectSuperseded */
  retired: PlayTrackRelease[];
}

export interface PlanContext {
  /** listing languages (edits.listings); required when notes are given */
  languages: string[];
  /** known versionCodes: track releases ∪ bundles. Required for promote. */
  candidates: string[];
  /** releases of every track, to reuse releaseNotes / name for a versionCode when none are given */
  knownReleases?: PlayTrackRelease[];
  /** releaseKey()s of releases that Play reports NOT_APPROVED; they are superseded, never kept or retired */
  notApprovedKeys?: string[];
  /** wizard preview: skip the expectSuperseded guard */
  dryRun?: boolean;
}

const OP = 'planTrackUpdate';

function validation(message: string): StoreError {
  return new StoreError({ kind: 'validation', store: 'google', op: OP, message, details: [{ detail: message }] });
}

/** Stable key of a release: its versionCodes, numerically sorted, comma-joined. */
export function releaseKey(r: Pick<PlayTrackRelease, 'versionCodes'>): string {
  return [...r.versionCodes].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b)).join(',');
}

function sameKeys(a: string[], b: string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((k) => sb.has(k));
}

function isRollout(intent: PromoteInput | RolloutInput): intent is RolloutInput {
  return 'op' in intent;
}

function checkFraction(f: number | undefined, label: string): number {
  if (f === undefined || !Number.isFinite(f) || f <= 0 || f >= 1) {
    throw validation(`${label}: rollout fraction must be greater than 0 and less than 1`);
  }
  return f;
}

/** Copies a release keeping only the fields Play accepts back (name, versionCodes, status, userFraction, notes, …). */
function keep(r: PlayTrackRelease): PlayTrackRelease {
  const out: PlayTrackRelease = {
    name: r.name,
    versionCodes: [...r.versionCodes],
    status: r.status,
    userFraction: r.userFraction,
    releaseNotes: r.releaseNotes.map((n) => ({ ...n })),
  };
  if (r.countryTargeting !== undefined) out.countryTargeting = r.countryTargeting;
  if (r.inAppUpdatePriority !== undefined) out.inAppUpdatePriority = r.inAppUpdatePriority;
  return out;
}

function notesFor(versionCode: string, notes: string | undefined, ctx: PlanContext): PlayReleaseNote[] {
  if (notes !== undefined && notes.trim() !== '') {
    if (ctx.languages.length === 0) throw validation('The app has no store listing languages to copy the notes to');
    return ctx.languages.map((language) => ({ language, text: notes }));
  }
  const existing = (ctx.knownReleases ?? []).find((r) => r.versionCodes.includes(versionCode) && r.releaseNotes.length);
  return existing ? existing.releaseNotes.map((n) => ({ ...n })) : [];
}

function nameFor(versionCode: string, releaseName: string | undefined, ctx: PlanContext): string | null {
  if (releaseName !== undefined && releaseName.trim() !== '') return releaseName.trim();
  return (ctx.knownReleases ?? []).find((r) => r.versionCodes.includes(versionCode) && r.name)?.name ?? null;
}

function planPromote(current: PlayTrackRelease[], input: PromoteInput, ctx: PlanContext): TrackPlan {
  const production = input.track === 'production';
  if (!ctx.candidates.includes(input.versionCode)) {
    throw validation(`Version code ${input.versionCode} is not an uploaded build of this app`);
  }
  if (input.status === 'inProgress' && !production) {
    throw validation('Staged rollout is only available on the production track');
  }
  if (input.status !== 'inProgress' && input.userFraction !== undefined) {
    throw validation('A rollout fraction is only allowed for a staged (inProgress) release');
  }
  const fresh: PlayTrackRelease = {
    name: nameFor(input.versionCode, input.releaseName, ctx),
    versionCodes: [input.versionCode],
    status: input.status,
    userFraction: input.status === 'inProgress' ? checkFraction(input.userFraction, 'Staged rollout') : null,
    releaseNotes: notesFor(input.versionCode, input.notes, ctx),
  };
  const notApproved = new Set(ctx.notApprovedKeys ?? []);
  const isLiveCompleted = (r: PlayTrackRelease) => r.status === 'completed' && !notApproved.has(releaseKey(r));

  if (input.status === 'draft') {
    // existing non-draft releases unchanged + the new draft; an existing draft is superseded
    const drafts = current.filter((r) => r.status === 'draft');
    return {
      releases: [...current.filter((r) => r.status !== 'draft').map(keep), fresh],
      superseded: drafts.map(keep),
      retired: [],
    };
  }
  if (!production) {
    // testing track, completed: `[new completed]`; every release previously on the track is superseded
    return { releases: [fresh], superseded: current.map(keep), retired: [] };
  }
  const pending = current.filter((r) => !isLiveCompleted(r));
  const live = current.filter(isLiveCompleted);
  if (input.status === 'completed') {
    // full start: only `[new completed]` (documented example (c)); the live completed release retires
    return { releases: [fresh], superseded: pending.map(keep), retired: live.map(keep) };
  }
  // staged start: live completed releases stay (they serve everyone outside the fraction)
  return { releases: [...live.map(keep), fresh], superseded: pending.map(keep), retired: [] };
}

function planRollout(current: PlayTrackRelease[], input: RolloutInput): TrackPlan {
  if (input.track !== 'production') throw validation('Rollout changes are only available on the production track');
  const key = releaseKey(input);
  const target = current.find((r) => releaseKey(r) === key);
  if (!target) throw validation(`Release ${key} is no longer on the production track`);
  const others = current.filter((r) => r !== target);
  const readBack = (patched: PlayTrackRelease): TrackPlan => ({
    releases: current.map((r) => (r === target ? patched : keep(r))),
    superseded: [],
    retired: [],
  });

  switch (input.op) {
    case 'set_fraction': {
      if (target.status !== 'inProgress') throw validation('Only an active staged rollout can change its percentage');
      const next = checkFraction(input.userFraction, 'Set rollout');
      if (target.userFraction !== null && next <= target.userFraction) {
        throw validation('The rollout percentage can only increase');
      }
      return readBack({ ...keep(target), userFraction: next });
    }
    case 'halt':
      if (target.status !== 'inProgress') throw validation('Only an active staged rollout can be halted');
      return readBack({ ...keep(target), status: 'halted' });
    case 'resume': {
      if (target.status !== 'halted') throw validation('Only a halted release can be resumed');
      if (target.userFraction === null) throw validation('This release can only resume to 100 %: use Complete');
      const fraction = input.userFraction === undefined ? target.userFraction : checkFraction(input.userFraction, 'Resume');
      return readBack({ ...keep(target), status: 'inProgress', userFraction: fraction });
    }
    case 'complete': {
      if (target.status !== 'inProgress' && target.status !== 'halted') {
        throw validation('Only a rolling out or halted release can be completed');
      }
      // `[target as completed]` (documented example (c)): userFraction removed, and countryTargeting too (Play
      // allows it only on inProgress production releases; a completed release serves every country). Other
      // pending releases (e.g. a draft made in Play Console) are kept unchanged, so none is superseded; older
      // completed releases retire.
      const completed: PlayTrackRelease = { ...keep(target), status: 'completed', userFraction: null };
      delete completed.countryTargeting;
      const pending = others.filter((r) => r.status !== 'completed');
      return {
        releases: [completed, ...pending.map(keep)],
        superseded: [],
        retired: others.filter((r) => r.status === 'completed').map(keep),
      };
    }
  }
}

/**
 * Plans the PUT body for `current` (the read-back releases of the target track). Throws StoreError `validation`
 * for an impossible intent, and `state_conflict` when the releases it would supersede differ from the ones the user
 * confirmed (`expectSuperseded`; rollout ops confirm none). Nothing is ever dropped silently.
 */
export function planTrackUpdate(
  current: PlayTrackRelease[],
  intent: PromoteInput | RolloutInput,
  ctx: PlanContext,
): TrackPlan {
  const plan = isRollout(intent) ? planRollout(current, intent) : planPromote(current, intent, ctx);
  if (!ctx.dryRun) {
    const expected = isRollout(intent) ? [] : intent.expectSuperseded;
    if (!sameKeys(plan.superseded.map(releaseKey), expected)) {
      throw new StoreError({
        kind: 'state_conflict',
        store: 'google',
        op: OP,
        message: 'Track changed since you confirmed: review again',
        details: [{ detail: 'Track changed since you confirmed: review again' }],
      });
    }
  }
  return plan;
}
