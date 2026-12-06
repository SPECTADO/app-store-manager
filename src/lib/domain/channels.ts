import type { AppleAppState, AppleBetaGroup, AppleBuild, AppleVersion } from '@/lib/stores/apple/types';
import type { GoogleAppState } from '@/lib/stores/google/types';
import { classifyTrack, releaseName, trackNames, trackSummaries } from './classify-google';
import {
  REPLACED,
  RFD,
  compareVersionCodes,
  isoTime,
  joinReleases,
  liveVersion,
  pendingVersion,
  playPhase,
  playRawState,
  rawVersionState,
  sortVersions,
  versionState,
  type JoinedRelease,
} from './release-stage';
import type { ChannelKind, ChannelRow, ChannelSlot, ChannelState, SnapshotEntryRefs, SnapshotRollout } from './types';

/**
 * The per-channel model of the dashboard (design v2-rework §3.1/§3.2, ADR-0026). Pure: no I/O, no clock.
 * `effectiveExternalState` is also used by build usage (W4b).
 */

/** Labels and badge tones of the ten channel states (§3.1). */
export const CHANNEL_STATE_META: Record<ChannelState, { label: string; tone: 'green' | 'blue' | 'amber' | 'red' | 'gray' }> = {
  available: { label: 'Available', tone: 'green' },
  in_review: { label: 'In review', tone: 'blue' },
  waiting_for_review: { label: 'Waiting for review', tone: 'blue' },
  rejected: { label: 'Rejected', tone: 'red' },
  rolling_out: { label: 'Rolling out', tone: 'blue' },
  halted: { label: 'Halted', tone: 'amber' },
  approved: { label: 'Approved', tone: 'amber' },
  processing: { label: 'Processing', tone: 'gray' },
  needs_action: { label: 'Needs action', tone: 'amber' },
  empty: { label: 'Empty', tone: 'gray' },
};

/** Hint of the previous version served while the live version's phased release runs (§3.1). */
export const PHASED_PREVIOUS_HINT = 'Served to users not yet in the phased rollout';

type Tone = Exclude<ChannelState, 'empty'>;

const slot = (
  base: Pick<ChannelSlot, 'version' | 'build' | 'since' | 'refs'>,
  s: { state: Tone; rawState: string; hint?: string | undefined; quiet?: true; rollout?: SnapshotRollout },
): ChannelSlot => {
  const out: ChannelSlot = { version: base.version, build: base.build, state: s.state, rawState: s.rawState, refs: base.refs, since: base.since };
  if (s.rollout) out.rollout = s.rollout;
  if (s.hint) out.hint = s.hint;
  if (s.quiet) out.quiet = true;
  return out;
};

const unknownState = (raw: string): { state: Tone; hint: string } => ({ state: 'needs_action', hint: `Unknown state ${raw}` });

// ── §3.2 Apple production ──────────────────────────────────────────────────────────────────────────────────

/** The §3.2 mapping of one App Store version (state and hint; rollout for phased releases). */
export function appleVersionSlot(v: AppleVersion): ChannelSlot {
  const raw = rawVersionState(v);
  const refs: SnapshotEntryRefs = { versionId: v.id };
  if (v.build) refs.buildId = v.build.id;
  if (v.phased) refs.phasedId = v.phased.id;
  const base = { version: v.versionString, build: v.build?.number ?? null, since: v.createdDate, refs };
  const st = versionState(v);
  const of = (state: Tone, hint?: string, extra: { quiet?: true; rollout?: SnapshotRollout } = {}) =>
    slot(base, { state, rawState: raw, hint, ...extra });
  switch (st) {
    case RFD: {
      const ph = v.phased;
      if (ph && (ph.state === 'ACTIVE' || ph.state === 'PAUSED')) {
        const rollout: SnapshotRollout = { kind: 'phased', state: ph.state, day: ph.day, pauseDays: ph.totalPauseDuration };
        return ph.state === 'ACTIVE' ? of('rolling_out', undefined, { rollout }) : of('halted', 'Phased release paused', { rollout });
      }
      return of('available');
    }
    case 'WAITING_FOR_REVIEW':
      return of('waiting_for_review');
    case 'IN_REVIEW':
    case 'WAITING_FOR_EXPORT_COMPLIANCE':
      return of('in_review');
    case 'PENDING_DEVELOPER_RELEASE':
      return of('approved', 'Approved: release when ready');
    case 'PENDING_APPLE_RELEASE':
      return of('approved', 'Held until the matching OS release');
    case 'PROCESSING_FOR_DISTRIBUTION':
      return of('processing', 'Going live (up to 24 h)');
    case 'REJECTED':
    case 'METADATA_REJECTED':
    case 'INVALID_BINARY':
      return of('rejected');
    case 'READY_FOR_REVIEW':
      return of('needs_action', 'Assembled, not submitted');
    case 'PREPARE_FOR_SUBMISSION':
      return of('needs_action', 'Draft', { quiet: true });
    case 'DEVELOPER_REJECTED':
      return of('needs_action', 'Prepared, not submitted');
    case 'ACCEPTED':
      return of('needs_action', 'Partially accepted: resolve or remove the rejected item');
    case 'REMOVED_FROM_SALE':
    case 'DEVELOPER_REMOVED_FROM_SALE':
      return of('needs_action', 'Removed from sale');
    case 'PENDING_CONTRACT':
      return of('needs_action', 'Pending contract');
    default: {
      const u = unknownState(raw);
      return of(u.state, u.hint);
    }
  }
}

// ── §3.2 TestFlight ────────────────────────────────────────────────────────────────────────────────────────

const EXTERNAL_AVAILABLE: readonly string[] = ['IN_BETA_TESTING', 'READY_FOR_BETA_TESTING', 'BETA_APPROVED'];
const INTERNAL_AVAILABLE: readonly string[] = ['IN_BETA_TESTING', 'READY_FOR_BETA_TESTING'];

/** The §3.2 mapping of one TestFlight build in one group (external groups read `externalState`, internal `internalState`). */
export function testflightBuildSlot(build: AppleBuild, group: AppleBetaGroup): ChannelSlot {
  const external = !group.isInternal;
  const eff = external ? effectiveExternalState(build) : build.internalState;
  const base = { version: build.marketingVersion, build: build.number, since: build.uploadedDate, refs: { buildId: build.id } };
  const raw = eff ?? '';
  const of = (state: Tone, hint?: string) => slot(base, { state, rawState: raw, hint });
  // An expired build can stay assigned to a group. The row rules of §3.1 never see one (they filter `!expired`);
  // the channel page lists it, labelled "Expired".
  if (build.expired || eff === 'EXPIRED') return of('needs_action', 'Expired');
  if (build.processingState === 'PROCESSING' || eff === 'PROCESSING') return of('processing');
  if (eff !== null) {
    if (external && EXTERNAL_AVAILABLE.includes(eff)) return of('available');
    if (!external && INTERNAL_AVAILABLE.includes(eff)) return of('available');
    if (external && eff === 'WAITING_FOR_BETA_REVIEW') return of('waiting_for_review', 'Beta App Review');
    if (external && eff === 'IN_BETA_REVIEW') return of('in_review', 'Beta App Review');
    if (eff === 'IN_EXPORT_COMPLIANCE_REVIEW') return of('in_review', 'Export compliance review');
    if (external && eff === 'BETA_REJECTED') return of('rejected', 'Beta App Review rejected');
    if (external && eff === 'READY_FOR_BETA_SUBMISSION') return of('needs_action', 'Ready to submit for beta review');
    if (eff === 'MISSING_EXPORT_COMPLIANCE') return of('needs_action', 'Missing export compliance');
    if (eff === 'PROCESSING_EXCEPTION') return of('needs_action', 'Processing exception');
    const u = unknownState(eff);
    return of(u.state, u.hint);
  }
  return of('needs_action', 'State not reported');
}

// ── §3.2 Google Play ───────────────────────────────────────────────────────────────────────────────────────

/** The §3.2 mapping of one joined Play release (any track). */
export function playReleaseSlot(j: JoinedRelease, labels: Readonly<Record<string, string>>): ChannelSlot {
  const refs: SnapshotEntryRefs = { versionCodes: [...j.versionCodes] };
  if (j.summary?.track) refs.track = j.summary.track;
  const base = { version: releaseName(j, labels), build: j.maxVersionCode || null, since: null, refs };
  const raw = playRawState(j);
  const of = (state: Tone, hint?: string, extra: { quiet?: true; rollout?: SnapshotRollout } = {}) =>
    slot(base, { state, rawState: raw, hint, ...extra });
  const phase = playPhase(j);
  const staged = (status: 'inProgress' | 'halted'): SnapshotRollout => ({
    kind: 'staged',
    status,
    fraction: j.release?.userFraction ?? null,
  });
  switch (phase) {
    case 'completed':
      return of('available');
    case 'inProgress':
      return of('rolling_out', undefined, { rollout: staged('inProgress') });
    case 'halted':
      return of('halted', 'Rollout halted', { rollout: staged('halted') });
    case 'in_review':
      return of('in_review');
    case 'approved_unpublished':
      return of('approved', 'Publish in Play Console');
    case 'not_approved':
      return of('rejected', 'See Play Console');
    case 'not_sent':
      return of('needs_action', 'Send for review in Play Console');
    case 'draft':
      return of('needs_action', 'Draft', { quiet: true });
    case 'unknown':
      return of('needs_action', `Unknown state ${raw || 'UNSPECIFIED'}`);
  }
}

// ── §3.1 row selection ─────────────────────────────────────────────────────────────────────────────────────

const LIVE_ISH: readonly ChannelState[] = ['available', 'rolling_out', 'halted'];

/**
 * The four-case rule of §3.1. `items` are the channel's slots, newest first. Returns current / next and the row state.
 */
function selectRow(items: readonly ChannelSlot[]): Pick<ChannelRow, 'state' | 'current' | 'next'> {
  if (items.length === 0) return { state: 'empty', current: null, next: null };
  const li = items.findIndex((i) => LIVE_ISH.includes(i.state));
  if (li < 0) return { state: items[0]?.state ?? 'empty', current: items[0] ?? null, next: null };
  const live = items[li] as ChannelSlot;
  let current: ChannelSlot = live;
  let next: ChannelSlot | null = null;
  const older = live.state === 'available' ? undefined : items.slice(li + 1).find((i) => i.state === 'available');
  if (older) {
    current = older;
    next = live;
  } else {
    next = items[0] && li > 0 ? items[0] : null; // every item before the first live-ish one has another state
  }
  const state = next && (next.state === 'rolling_out' || next.state === 'halted') ? next.state : current.state;
  return { state, current, next };
}

const byDateDesc = <T,>(date: (x: T) => string | null | undefined) => (a: T, b: T) => isoTime(date(b)) - isoTime(date(a));

/** One row per Apple channel: Production, internal groups by name, then external groups by name. */
export function appleChannels(state: Pick<AppleAppState, 'versions' | 'builds' | 'groups'>): ChannelRow[] {
  const rows: ChannelRow[] = [];

  const live = liveVersion(state.versions);
  const pending = pendingVersion(state.versions);
  const items: { slot: ChannelSlot; date: string }[] = [];
  if (live) items.push({ slot: appleVersionSlot(live), date: live.createdDate });
  if (pending && !(versionState(pending) === 'PREPARE_FOR_SUBMISSION' && !pending.build)) {
    items.push({ slot: appleVersionSlot(pending), date: pending.createdDate });
  }
  if (live?.phased && (live.phased.state === 'ACTIVE' || live.phased.state === 'PAUSED')) {
    const older = sortVersions(state.versions).slice(sortVersions(state.versions).indexOf(live) + 1);
    const previous = older.find((v) => versionState(v) === RFD) ?? older.find((v) => versionState(v) === REPLACED);
    if (previous) {
      items.push({
        slot: { ...appleVersionSlot(previous), state: 'available', rawState: rawVersionState(previous), hint: PHASED_PREVIOUS_HINT },
        date: previous.createdDate,
      });
    }
  }
  items.sort((a, b) => isoTime(b.date) - isoTime(a.date));
  rows.push({ key: 'apple:production', store: 'apple', kind: 'production', name: 'Production', ...selectRow(items.map((i) => i.slot)) });

  const byName = (a: AppleBetaGroup, b: AppleBetaGroup) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });
  const groups = [...state.groups.filter((g) => g.isInternal).sort(byName), ...state.groups.filter((g) => !g.isInternal).sort(byName)];
  for (const g of groups) {
    const builds = state.builds
      .filter(
        (b) =>
          !b.expired &&
          (b.processingState === 'PROCESSING' || b.processingState === 'VALID') &&
          (b.groupIds.includes(g.id) || (g.isInternal && g.hasAccessToAllBuilds)),
      )
      .sort(byDateDesc((b) => b.uploadedDate));
    const row: ChannelRow = {
      key: `apple:group:${g.id}`,
      store: 'apple',
      kind: g.isInternal ? 'testflight_internal' : 'testflight_external',
      name: g.name,
      ...selectRow(builds.map((b) => testflightBuildSlot(b, g))),
      groupId: g.id,
    };
    if (!g.isInternal && g.publicLinkEnabled) row.publicLink = g.publicLink;
    if (g.hasAccessToAllBuilds) row.allBuilds = true;
    rows.push(row);
  }
  return rows;
}

/** One row per Play channel: production, internal (one or two), closed tracks by name, open when used. */
export function googleChannels(
  state: Pick<GoogleAppState, 'tracks' | 'summaries'>,
  labels: Readonly<Record<string, string>>,
): ChannelRow[] {
  const names = trackNames(state.tracks, state.summaries).filter((n) => !n.includes(':'));
  const rowFor = (track: string, kind: ChannelKind, name: string): ChannelRow => {
    const releases = state.tracks.find((t) => t.track === track)?.releases ?? [];
    const joined = joinReleases(releases, trackSummaries(state.summaries, track)).sort((a, b) =>
      compareVersionCodes(b.maxVersionCode, a.maxVersionCode),
    );
    const slots = joined.map((j) => {
      const s = playReleaseSlot(j, labels);
      return { ...s, refs: { ...s.refs, track } };
    });
    return { key: `google:track:${track}`, store: 'google', kind, name, ...selectRow(slots), track };
  };
  const rows: ChannelRow[] = [];
  rows.push(rowFor('production', 'production', 'Production'));
  const internals = ['internal', 'qa'].filter((n) => names.includes(n));
  if (internals.length === 0) rows.push(rowFor('internal', 'play_internal', 'Internal testing'));
  for (const n of internals) rows.push(rowFor(n, 'play_internal', internals.length > 1 ? `Internal testing · ${n}` : 'Internal testing'));
  for (const n of names.filter((x) => classifyTrack(x).kind === 'closed').sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))) {
    rows.push(rowFor(n, 'play_closed', `Closed testing · ${n}`));
  }
  if (names.includes('beta') && trackInUse(state, 'beta')) rows.push(rowFor('beta', 'play_open', 'Open testing'));
  return rows;
}

/** Does the track hold a release (in the edit's tracks, or in the release summaries)? */
export function trackInUse(state: Pick<GoogleAppState, 'tracks' | 'summaries'>, track: string): boolean {
  return (state.tracks.find((t) => t.track === track)?.releases.length ?? 0) > 0 || (trackSummaries(state.summaries, track)?.length ?? 0) > 0;
}

export const OPEN_TESTING_UNUSED = 'Open testing holds no release: it is managed here only once it has one (start it in Play Console)';

/**
 * Function 2: open testing is a channel only while it holds a release. The channel list hides the row; this is the
 * same rule for the channel page and for sending a build, so the hidden channel is not reachable by its URL.
 * null = the track is managed.
 */
export function unusedOpenTrackRefusal(state: Pick<GoogleAppState, 'tracks' | 'summaries'>, track: string): string | null {
  return classifyTrack(track).kind === 'open' && !trackInUse(state, track) ? OPEN_TESTING_UNUSED : null;
}

/** betaReview.state → the external build state it stands for (§3.2). */
const BETA_REVIEW_EXTERNAL: Readonly<Record<string, string>> = {
  WAITING_FOR_REVIEW: 'WAITING_FOR_BETA_REVIEW',
  IN_REVIEW: 'IN_BETA_REVIEW',
  REJECTED: 'BETA_REJECTED',
};

/**
 * The betaReview fallback of §3.2, stated once (the same rule as `appleBuildEntries`): when `externalState` is null
 * or READY_FOR_BETA_SUBMISSION and the build has a betaReview, the effective external state is taken from the
 * review (WAITING_FOR_REVIEW → WAITING_FOR_BETA_REVIEW, IN_REVIEW → IN_BETA_REVIEW, REJECTED → BETA_REJECTED); any
 * other review state keeps `externalState`.
 */
export function effectiveExternalState(build: Pick<AppleBuild, 'externalState' | 'betaReview'>): string | null {
  const { externalState, betaReview } = build;
  if (betaReview && (externalState === null || externalState === 'READY_FOR_BETA_SUBMISSION')) {
    return BETA_REVIEW_EXTERNAL[betaReview.state] ?? externalState;
  }
  return externalState;
}
