import type { AppleVersion } from '@/lib/stores/apple/types';
import type { StoreName } from '@/lib/stores/errors';
import { releaseKey } from '@/lib/stores/google/plan-track-update';
import type { MockAppleApp, MockGoogleApp, MockScheduledTransition, MockWorld } from './fixture';
import { nowIso } from './world';

/**
 * Timed review transitions of the MOCK stores (store-adapter.md §5). Transitions are scheduled with an absolute
 * time and applied lazily (every mock adapter call first runs `applyDue`), so reads stay idempotent and nothing
 * needs a background timer. `advanceReview` applies the next one immediately (health page mock controls, tests).
 *
 * Transition strings ('<kind>:<id>:<STEP>'):
 *   asr:<submissionId>:IN_REVIEW | DECIDE | CANCELED     Apple review submission
 *   asv:<versionId>:READY_FOR_DISTRIBUTION               Apple release request finished
 *   beta:<buildId>:IN_BETA_REVIEW | DECIDE               TestFlight beta review
 *   play:<track>:<releaseKey>:DECIDE | PUBLISH           Play review / managed publish (track may contain ':')
 * DECIDE steps take the review outcome: forced by advanceReview, else rejected iff the What's New / release notes
 * contain '[reject]'.
 */

export type ReviewOutcome = 'approve' | 'reject';

export const REJECT_MARKER = '[reject]';

/** Apple version states after which a version is no longer "in flight". */
export const APPLE_CLOSED_STATES: readonly string[] = [
  'READY_FOR_DISTRIBUTION',
  'REPLACED_WITH_NEW_VERSION',
  'REMOVED_FROM_SALE',
  'DEVELOPER_REMOVED_FROM_SALE',
];
export const APPLE_REJECTED_STATES: readonly string[] = ['REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY'];

export function schedule(
  world: MockWorld,
  store: StoreName,
  ref: string,
  delays: number,
  transition: string,
): void {
  world.scheduled.push({ at: world.clock() + delays * world.reviewDelayMs, store, ref, transition });
}

/** Drops scheduled transitions whose string starts with `prefix` (e.g. a cancelled review). */
export function unschedule(world: MockWorld, prefix: string): void {
  world.scheduled = world.scheduled.filter((t) => !t.transition.startsWith(prefix));
}

function takeNext(world: MockWorld, filter: (t: MockScheduledTransition) => boolean): MockScheduledTransition | null {
  let best: MockScheduledTransition | null = null;
  for (const t of world.scheduled) if (filter(t) && (best === null || t.at < best.at)) best = t;
  if (best) world.scheduled.splice(world.scheduled.indexOf(best), 1);
  return best;
}

/** Applies every transition that is due (at ≤ clock), oldest first. */
export function applyDue(world: MockWorld): void {
  const now = world.clock();
  for (let t = takeNext(world, (x) => x.at <= now); t; t = takeNext(world, (x) => x.at <= now)) {
    applyTransition(world, t);
  }
}

const isDecision = (t: MockScheduledTransition) => t.transition.endsWith(':DECIDE');

/**
 * Applies the next scheduled transition of (store, ref) now. With an `outcome`, it keeps applying until the review
 * decision itself has been applied with that outcome, so one "Reject review" click rejects a waiting submission.
 * If nothing is scheduled, a review that came with the seed (e.g. Play IN_REVIEW, a waiting beta build) is decided.
 * Returns the applied transition strings.
 */
export function advanceReview(world: MockWorld, store: StoreName, ref: string, outcome?: ReviewOutcome): string[] {
  const mine = (t: MockScheduledTransition) => t.store === store && t.ref === ref;
  if (!world.scheduled.some(mine)) scheduleSeededReviews(world, store, ref);
  const applied: string[] = [];
  for (let t = takeNext(world, mine); t; t = outcome && !isDecision(t) ? takeNext(world, mine) : null) {
    applyTransition(world, t, outcome);
    applied.push(t.transition);
  }
  return applied;
}

function scheduleSeededReviews(world: MockWorld, store: StoreName, ref: string): void {
  if (store === 'apple') {
    const app = world.apple[ref];
    if (!app) return;
    for (const s of app.submissions) {
      if (s.state === 'WAITING_FOR_REVIEW' || s.state === 'IN_REVIEW') schedule(world, store, ref, 0, `asr:${s.id}:DECIDE`);
    }
    for (const b of app.builds) {
      const st = b.betaReview?.state;
      if (st === 'WAITING_FOR_REVIEW' || st === 'IN_REVIEW') schedule(world, store, ref, 0, `beta:${b.id}:DECIDE`);
    }
    return;
  }
  const pkg = world.google[ref];
  if (!pkg) return;
  for (const [track, list] of Object.entries(pkg.summaries)) {
    for (const s of list) {
      if (s.lifecycle === 'IN_REVIEW') schedule(world, store, ref, 0, `play:${track}:${releaseKey(s)}:DECIDE`);
      if (s.lifecycle === 'APPROVED_NOT_PUBLISHED') schedule(world, store, ref, 0, `play:${track}:${releaseKey(s)}:PUBLISH`);
    }
  }
}

function applyTransition(world: MockWorld, t: MockScheduledTransition, outcome?: ReviewOutcome): void {
  if (t.store === 'apple') {
    const app = world.apple[t.ref];
    if (app) applyApple(world, app, t.transition, outcome);
    return;
  }
  const pkg = world.google[t.ref];
  if (pkg) applyGoogle(pkg, t.transition, outcome);
}

// ── Apple ────────────────────────────────────────────────────────────────────────────────────────────────────

/** Schedules WAITING_FOR_REVIEW → +1 IN_REVIEW → +2 decision for a just-submitted review submission. */
export function scheduleAppleReview(world: MockWorld, appId: string, submissionId: string): void {
  unschedule(world, `asr:${submissionId}:`);
  schedule(world, 'apple', appId, 1, `asr:${submissionId}:IN_REVIEW`);
  schedule(world, 'apple', appId, 2, `asr:${submissionId}:DECIDE`);
}

export function scheduleBetaReview(world: MockWorld, appId: string, buildId: string): void {
  unschedule(world, `beta:${buildId}:`);
  schedule(world, 'apple', appId, 1, `beta:${buildId}:IN_BETA_REVIEW`);
  schedule(world, 'apple', appId, 2, `beta:${buildId}:DECIDE`);
}

function applyApple(world: MockWorld, app: MockAppleApp, transition: string, outcome?: ReviewOutcome): void {
  const [kind = '', id = '', step = ''] = transition.split(':');
  if (kind === 'asr') {
    const sub = app.submissions.find((s) => s.id === id);
    if (!sub) return;
    const versionsOf = () =>
      sub.items.flatMap((i) => app.versions.filter((v) => v.id === i.versionId && i.state !== 'REMOVED'));
    if (step === 'IN_REVIEW' && sub.state === 'WAITING_FOR_REVIEW') {
      sub.state = 'IN_REVIEW';
      for (const v of versionsOf()) if (v.state === 'WAITING_FOR_REVIEW') v.state = 'IN_REVIEW';
    } else if (step === 'DECIDE' && (sub.state === 'WAITING_FOR_REVIEW' || sub.state === 'IN_REVIEW')) {
      const reject = outcome ? outcome === 'reject' : versionsOf().some((v) => hasRejectMarker(app, v));
      if (reject) {
        sub.state = 'UNRESOLVED_ISSUES';
        for (const item of sub.items) {
          if (item.state !== 'READY_FOR_REVIEW') continue;
          item.state = 'REJECTED';
          const v = app.versions.find((x) => x.id === item.versionId);
          if (v) v.state = 'REJECTED';
        }
      } else {
        completeSubmission(world, app, sub.id);
      }
    } else if (step === 'CANCELED' && sub.state === 'CANCELING') {
      sub.state = 'COMPLETE';
      for (const item of sub.items) {
        if (item.state === 'REMOVED') continue;
        item.state = 'REMOVED';
        const v = app.versions.find((x) => x.id === item.versionId);
        if (v && !APPLE_CLOSED_STATES.includes(v.state)) v.state = 'DEVELOPER_REJECTED';
      }
    }
    return;
  }
  if (kind === 'asv' && step === 'READY_FOR_DISTRIBUTION') {
    const v = app.versions.find((x) => x.id === id);
    if (v?.state === 'PROCESSING_FOR_DISTRIBUTION') goLive(world, app, v);
    return;
  }
  if (kind === 'beta') {
    const b = app.builds.find((x) => x.id === id);
    if (!b?.betaReview) return;
    if (step === 'IN_BETA_REVIEW' && b.betaReview.state === 'WAITING_FOR_REVIEW') {
      b.betaReview.state = 'IN_REVIEW';
      b.externalState = 'IN_BETA_REVIEW';
    } else if (step === 'DECIDE' && (b.betaReview.state === 'WAITING_FOR_REVIEW' || b.betaReview.state === 'IN_REVIEW')) {
      const reject = outcome === 'reject';
      b.betaReview.state = reject ? 'REJECTED' : 'APPROVED';
      b.externalState = reject ? 'BETA_REJECTED' : 'BETA_APPROVED';
    }
  }
}

/** Every remaining item is approved; their versions move on (PENDING_DEVELOPER_RELEASE, or live if AFTER_APPROVAL). */
export function completeSubmission(world: MockWorld, app: MockAppleApp, submissionId: string): void {
  const sub = app.submissions.find((s) => s.id === submissionId);
  if (!sub) return;
  sub.state = 'COMPLETE';
  for (const item of sub.items) {
    if (item.state === 'REMOVED') continue;
    item.state = 'APPROVED';
    const v = app.versions.find((x) => x.id === item.versionId);
    if (v && !APPLE_CLOSED_STATES.includes(v.state)) {
      if (v.releaseType === 'AFTER_APPROVAL') goLive(world, app, v);
      else v.state = 'PENDING_DEVELOPER_RELEASE';
    }
  }
}

/** The version becomes live: the old live version is REPLACED_WITH_NEW_VERSION and an armed phased release starts. */
export function goLive(world: MockWorld, app: MockAppleApp, v: AppleVersion): void {
  for (const other of app.versions) {
    if (other !== v && other.state === 'READY_FOR_DISTRIBUTION') other.state = 'REPLACED_WITH_NEW_VERSION';
  }
  v.state = 'READY_FOR_DISTRIBUTION';
  if (v.phased?.state === 'INACTIVE') {
    v.phased = { ...v.phased, state: 'ACTIVE', day: 1, startDate: nowIso(world), totalPauseDuration: 0 };
  }
  app.hasLiveHistory = true;
}

export function hasRejectMarker(app: MockAppleApp, v: AppleVersion): boolean {
  return (app.localizations[v.id] ?? []).some((l) => l.whatsNew?.toLowerCase().includes(REJECT_MARKER) ?? false);
}

// ── Google ───────────────────────────────────────────────────────────────────────────────────────────────────

/** Play production review: IN_REVIEW now, decided after two review delays. */
export function schedulePlayReview(world: MockWorld, pkg: string, track: string, key: string): void {
  unschedule(world, `play:${track}:${key}:`);
  schedule(world, 'google', pkg, 2, `play:${track}:${key}:DECIDE`);
}

function parsePlay(transition: string): { track: string; key: string; step: string } | null {
  if (!transition.startsWith('play:')) return null;
  const body = transition.slice('play:'.length);
  const stepAt = body.lastIndexOf(':');
  const keyAt = body.lastIndexOf(':', stepAt - 1);
  if (stepAt < 0 || keyAt < 0) return null;
  return { track: body.slice(0, keyAt), key: body.slice(keyAt + 1, stepAt), step: body.slice(stepAt + 1) };
}

function applyGoogle(pkg: MockGoogleApp, transition: string, outcome?: ReviewOutcome): void {
  const parsed = parsePlay(transition);
  if (!parsed) return;
  const summary = (pkg.summaries[parsed.track] ?? []).find((s) => releaseKey(s) === parsed.key);
  if (!summary) return;
  const track = pkg.tracks.find((t) => t.track === parsed.track);
  const release = track?.releases.find((r) => releaseKey(r) === parsed.key);

  if (parsed.step === 'PUBLISH' && summary.lifecycle === 'APPROVED_NOT_PUBLISHED') {
    summary.lifecycle = 'PUBLISHED';
  } else if (parsed.step === 'DECIDE' && summary.lifecycle === 'IN_REVIEW') {
    const marked = release?.releaseNotes.some((n) => n.text.toLowerCase().includes(REJECT_MARKER)) ?? false;
    const reject = outcome ? outcome === 'reject' : marked;
    if (reject) summary.lifecycle = 'NOT_APPROVED';
    else summary.lifecycle = pkg.managedPublishing ? 'APPROVED_NOT_PUBLISHED' : 'PUBLISHED';
  } else {
    return;
  }
  // A release seen only through releases.list (seed) appears on the track once it is published.
  if (summary.lifecycle === 'PUBLISHED' && track && !release) {
    track.releases.push({
      name: summary.releaseName,
      versionCodes: [...summary.versionCodes],
      status: 'completed',
      userFraction: null,
      releaseNotes: [],
    });
  }
}
