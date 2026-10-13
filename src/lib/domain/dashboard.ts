import type { SnapshotRow } from '@/db/schema';
import type { StatsView } from './stats/present';
import type { AccountHealth, Bucket, PlayReleaseStage, SnapshotEntry, Store, StoreSnapshot } from './types';

/**
 * Dashboard aggregation (domain-model.md §2) and the entry helpers the classifiers share. Pure: time is a parameter.
 */

// ── Entry helpers ──────────────────────────────────────────────────────────────────────────────────────────

export type EntryBucket = Bucket | 'draft';

/** Display order of buckets on the product page and inside a snapshot. */
export const BUCKET_ORDER: readonly EntryBucket[] = [
  'live',
  'public_testing',
  'private_testing',
  'pending_review',
  'needs_action',
  'rejected',
  'draft',
];

/** Build numbers / versionCodes: dotted numeric compare ("1.10" > "1.9"), text as the tie-break. */
export function compareBuildNumbers(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  const pa = a.split('.');
  const pb = b.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const na = Number(pa[i] ?? 0);
    const nb = Number(pb[i] ?? 0);
    if (Number.isNaN(na) || Number.isNaN(nb)) break;
    if (na !== nb) return na - nb;
  }
  return a.localeCompare(b);
}

/**
 * Orders entries by bucket (stable inside a bucket) and makes `key` unique: one store object can drive two entries
 * (a halted Play rollout is live and needs_action; a paused phased release likewise), so a repeated key gets a
 * `:<bucket>` suffix.
 */
export function finalizeEntries(entries: readonly SnapshotEntry[]): SnapshotEntry[] {
  const sorted = [...entries].sort((a, b) => BUCKET_ORDER.indexOf(a.bucket) - BUCKET_ORDER.indexOf(b.bucket));
  const seen = new Set<string>();
  return sorted.map((e) => {
    let key = e.key;
    if (seen.has(key)) key = `${e.key}:${e.bucket}`;
    for (let n = 2; seen.has(key); n++) key = `${e.key}:${e.bucket}:${n}`;
    seen.add(key);
    return key === e.key ? e : { ...e, key };
  });
}

/** needs_action + rejected: the `snapshots.attention` column and the dashboard sort. */
export function attentionCount(entries: readonly SnapshotEntry[]): number {
  return entries.filter((e) => e.bucket === 'needs_action' || e.bucket === 'rejected').length;
}

/** Product page: every entry grouped by bucket, incl. drafts, in display order. */
export function groupEntriesByBucket(entries: readonly SnapshotEntry[]): { bucket: EntryBucket; entries: SnapshotEntry[] }[] {
  return BUCKET_ORDER.map((bucket) => ({ bucket, entries: entries.filter((e) => e.bucket === bucket) })).filter(
    (g) => g.entries.length > 0,
  );
}

// ── Dashboard aggregation ──────────────────────────────────────────────────────────────────────────────────

export type DashboardSnapshot = Pick<SnapshotRow, 'status' | 'data' | 'dataFetchedAt' | 'attemptedAt' | 'error'>;

export interface DashboardAppInput {
  storeAppId: string;
  store: Store;
  name: string;
  /** null = no snapshot row yet ("waiting for first sync") */
  snapshot: DashboardSnapshot | null;
  /** Apple account deferral (sync.md §6); optional */
  accountHealth?: AccountHealth | null;
  /** usage stats view (stats.md §7); absent = no stats on this cell */
  stats?: StatsView | null;
  /** cached store icon URL (ADR-0020); absent/null = none */
  iconUrl?: string | null;
}

export interface DashboardProductInput {
  id: string;
  name: string;
  apps: DashboardAppInput[];
}

export interface DashboardCell {
  store: Store;
  storeAppId: string;
  name: string;
  /** current + rolling_out */
  live: SnapshotEntry[];
  publicTesting: SnapshotEntry | null;
  privateTesting: SnapshotEntry | null;
  /** distinct private channels (TestFlight internal groups / Play internal + closed tracks) */
  privateChannelCount: number;
  pendingReview: SnapshotEntry[];
  needsAction: SnapshotEntry[];
  rejected: SnapshotEntry[];
  attention: number;
  stage: StoreSnapshot['stage'] | null;
  /** Google: false when a releases.list call failed (badge "review state unknown") */
  reviewStateKnown: boolean;
  freshness: Freshness;
  snapshot: DashboardSnapshot | null;
  /** usage stats (null = none to show; `enabled: false` hides them too) */
  stats: StatsView | null;
}

export interface DashboardRow {
  productId: string;
  name: string;
  apple: DashboardCell | null;
  google: DashboardCell | null;
  attention: number;
  /** product icon: the Apple app's icon, else the Google app's; null = placeholder */
  iconUrl: string | null;
}

/** Newest first: higher build number, then later `since`. */
function newestFirst(a: SnapshotEntry, b: SnapshotEntry): number {
  return compareBuildNumbers(b.build, a.build) || (b.since ?? '').localeCompare(a.since ?? '');
}

function channelsOf(entries: readonly SnapshotEntry[]): Set<string> {
  return new Set(
    entries.flatMap((e) =>
      (e.channel ?? '')
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean),
    ),
  );
}

export function dashboardCell(app: DashboardAppInput, now: number): DashboardCell {
  const data = app.snapshot?.data ?? null;
  const entries = data?.entries ?? [];
  const of = (bucket: Bucket) => entries.filter((e) => e.bucket === bucket);
  const live = of('live').sort((a, b) => (a.liveRole === 'current' ? -1 : 0) - (b.liveRole === 'current' ? -1 : 0));
  const privateEntries = of('private_testing').sort(newestFirst);
  const needsAction = of('needs_action');
  const rejected = of('rejected');
  return {
    store: app.store,
    storeAppId: app.storeAppId,
    name: app.name,
    live,
    publicTesting: of('public_testing').sort(newestFirst)[0] ?? null,
    privateTesting: privateEntries[0] ?? null,
    privateChannelCount: channelsOf(privateEntries).size,
    pendingReview: of('pending_review'),
    needsAction,
    rejected,
    attention: needsAction.length + rejected.length,
    stage: data?.stage ?? null,
    reviewStateKnown: data?.google?.reviewStateKnown ?? true,
    freshness: freshness(app.snapshot, now, app.accountHealth ?? null),
    snapshot: app.snapshot,
    stats: app.stats ?? null,
  };
}

export interface DashboardOptions {
  /** `?attention=1`: only products with something to resolve */
  attentionOnly?: boolean;
}

/** One row per product, Apple | Google cells; sorted by attention desc, then name. */
export function buildDashboard(products: readonly DashboardProductInput[], now: number, opts: DashboardOptions = {}): DashboardRow[] {
  const rows = products.map((p): DashboardRow => {
    const cell = (store: Store) => {
      const app = p.apps.find((a) => a.store === store);
      return app ? dashboardCell(app, now) : null;
    };
    const apple = cell('apple');
    const google = cell('google');
    const icon = (store: Store) => p.apps.find((a) => a.store === store)?.iconUrl ?? null;
    return {
      productId: p.id,
      name: p.name,
      apple,
      google,
      attention: (apple?.attention ?? 0) + (google?.attention ?? 0),
      iconUrl: icon('apple') ?? icon('google'),
    };
  });
  return rows
    .filter((r) => !opts.attentionOnly || r.attention > 0)
    .sort((a, b) => b.attention - a.attention || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
}

/** Short stage text for the product overview. */
export function stageLabel(stage: StoreSnapshot['stage'] | null): string | null {
  if (!stage) return null;
  if (stage.google) return PLAY_STAGE_LABELS[stage.google];
  if (stage.apple) {
    const pending = stage.apple.pending === null ? 'Unknown state' : APPLE_PENDING_LABELS[stage.apple.pending];
    const rollout = stage.apple.rollout === 'ACTIVE' || stage.apple.rollout === 'PAUSED' ? `; phased ${stage.apple.rollout.toLowerCase()}` : '';
    return `${pending}${rollout}`;
  }
  return null;
}

const APPLE_PENDING_LABELS = {
  settling: 'Previous submission settling',
  none: 'No version in preparation',
  draft: 'Draft',
  ready_for_review: 'Ready for review',
  in_review: 'In review',
  unresolved: 'Unresolved issues',
  awaiting_release: 'Approved, awaiting release',
  releasing: 'Releasing',
} as const;

const PLAY_STAGE_LABELS: Readonly<Record<PlayReleaseStage, string>> = {
  idle: 'Live, nothing pending',
  draft: 'Draft release',
  in_review: 'In review',
  not_sent: 'Not sent for review',
  approved_unpublished: 'Approved, awaiting publish in Play Console',
  rejected: 'Rejected',
  rolling_out: 'Staged rollout',
  halted: 'Rollout halted',
  halted_no_fraction: 'Release halted',
};

// ── Staleness (sync.md §6) ─────────────────────────────────────────────────────────────────────────────────

export type Freshness =
  | { kind: 'waiting' }
  | { kind: 'never' }
  | { kind: 'fresh' | 'amber' | 'stale'; ageMs: number }
  | { kind: 'deferred'; until: number; ageMs: number | null };

const MIN = 60_000;

function toMs(v: Date | number | null | undefined): number | null {
  if (v == null) return null;
  return typeof v === 'number' ? v : v.getTime();
}

/** ≤ 15 min fresh, 15–60 min amber, > 60 min stale; an error status is shown on top by the UI (data still shown). */
export function freshness(snapshot: DashboardSnapshot | null, now: number, health: AccountHealth | null = null): Freshness {
  const fetched = toMs(snapshot?.dataFetchedAt);
  const ageMs = fetched === null ? null : Math.max(0, now - fetched);
  if (health?.deferredUntil !== undefined && health.deferredUntil > now) {
    return { kind: 'deferred', until: health.deferredUntil, ageMs };
  }
  if (!snapshot) return { kind: 'waiting' };
  if (ageMs === null) return { kind: 'never' };
  return { kind: ageMs <= 15 * MIN ? 'fresh' : ageMs <= 60 * MIN ? 'amber' : 'stale', ageMs };
}
