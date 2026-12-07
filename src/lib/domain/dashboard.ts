import type { SnapshotRow } from '@/db/schema';
import type { StatsView } from './stats/present';
import type { AccountHealth, Bucket, ChannelRow, ChannelSlot, PlayReleaseStage, SnapshotEntry, Store, StoreSnapshot } from './types';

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
  /** one row per channel (design v2-rework §3.3): `snapshot.channels ?? []` */
  channels: ChannelRow[];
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
  /** the production channel serves a version to users (filter "available in stores") */
  inStore: boolean;
  /** what the production channel serves now; null = nothing live */
  production: ChannelSlot | null;
  /** the newest version (then build) in any testing channel, current or next; null = none */
  latestTest: { slot: ChannelSlot; channel: string } | null;
}

export interface DashboardRow {
  productId: string;
  name: string;
  apple: DashboardCell | null;
  google: DashboardCell | null;
  attention: number;
  /** product icon: the Apple app's icon, else the Google app's; null = placeholder */
  iconUrl: string | null;
  /** sort keys: the newer of the two stores' slots (null = none) */
  production: ChannelSlot | null;
  latestTest: ChannelSlot | null;
  /** sort keys: sum over the stores with stats enabled and a value (null = none) */
  downloads: number | null;
  active: number | null;
}

export function dashboardCell(app: DashboardAppInput, now: number): DashboardCell {
  const data = app.snapshot?.data ?? null;
  const entries = data?.entries ?? [];
  const of = (bucket: Bucket) => entries.filter((e) => e.bucket === bucket);
  const needsAction = of('needs_action');
  const rejected = of('rejected');
  const channels = data?.channels ?? [];
  const production = channels.find((c) => c.kind === 'production')?.current ?? null;
  let latestTest: DashboardCell['latestTest'] = null;
  for (const c of channels) {
    if (c.kind === 'production') continue;
    for (const slot of [c.current, c.next]) {
      if (slot && (!latestTest || compareSlots(slot, latestTest.slot) > 0)) latestTest = { slot, channel: c.name };
    }
  }
  return {
    store: app.store,
    storeAppId: app.storeAppId,
    name: app.name,
    channels,
    needsAction,
    rejected,
    attention: needsAction.length + rejected.length,
    stage: data?.stage ?? null,
    reviewStateKnown: data?.google?.reviewStateKnown ?? true,
    freshness: freshness(app.snapshot, now, app.accountHealth ?? null),
    snapshot: app.snapshot,
    stats: app.stats ?? null,
    inStore: production !== null,
    production,
    latestTest,
  };
}

/** Version first, then build, both dotted-numeric; a missing value is older. */
export function compareSlots(a: Pick<ChannelSlot, 'version' | 'build'>, b: Pick<ChannelSlot, 'version' | 'build'>): number {
  return compareBuildNumbers(a.version, b.version) || compareBuildNumbers(a.build, b.build);
}

/** `?store=`: which stores the product must be live in (production serves a version). */
export const DASHBOARD_AVAILABILITY = ['all', 'apple', 'google', 'both', 'none'] as const;
export type DashboardAvailability = (typeof DASHBOARD_AVAILABILITY)[number];

/** `?sort=`: attention and the numbers sort descending (newest / most first), name ascending. */
export const DASHBOARD_SORTS = ['attention', 'name', 'production', 'testing', 'downloads', 'active'] as const;
export type DashboardSort = (typeof DASHBOARD_SORTS)[number];

export interface DashboardOptions {
  /** `?attention=1`: only products with something to resolve */
  attentionOnly?: boolean;
  /** default 'all' */
  availability?: DashboardAvailability;
  /** default 'attention' */
  sort?: DashboardSort;
}

/** Reads the dashboard's query string; unknown values fall back to the defaults. */
export function parseDashboardQuery(sp: { attention?: string; store?: string; sort?: string }): Required<DashboardOptions> {
  const pick = <T extends string>(all: readonly T[], v: string | undefined, d: T): T => (all as readonly string[]).includes(v ?? '') ? (v as T) : d;
  return {
    attentionOnly: sp.attention === '1',
    availability: pick(DASHBOARD_AVAILABILITY, sp.store, 'all'),
    sort: pick(DASHBOARD_SORTS, sp.sort, 'attention'),
  };
}

function matchesAvailability(r: DashboardRow, a: DashboardAvailability): boolean {
  const apple = r.apple?.inStore === true;
  const google = r.google?.inStore === true;
  switch (a) {
    case 'all':
      return true;
    case 'apple':
      return apple;
    case 'google':
      return google;
    case 'both':
      return apple && google;
    case 'none':
      return !apple && !google;
  }
}

const newer = (a: ChannelSlot | null, b: ChannelSlot | null): ChannelSlot | null => (!a ? b : !b ? a : compareSlots(a, b) >= 0 ? a : b);

function sumStat(cells: (DashboardCell | null)[], key: 'downloads' | 'active'): number | null {
  let sum: number | null = null;
  for (const c of cells) {
    const n = c?.stats?.enabled ? c.stats[key].count : null;
    if (n !== null && n !== undefined) sum = (sum ?? 0) + n;
  }
  return sum;
}

/** Descending with nulls last. */
function desc<T>(a: T | null, b: T | null, cmp: (x: T, y: T) => number): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return cmp(b, a);
}

const byName = (a: DashboardRow, b: DashboardRow) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' });

const SORTERS: Record<DashboardSort, (a: DashboardRow, b: DashboardRow) => number> = {
  attention: (a, b) => b.attention - a.attention,
  name: () => 0,
  production: (a, b) => desc(a.production, b.production, compareSlots),
  testing: (a, b) => desc(a.latestTest, b.latestTest, compareSlots),
  downloads: (a, b) => desc(a.downloads, b.downloads, (x, y) => x - y),
  active: (a, b) => desc(a.active, b.active, (x, y) => x - y),
};

/** One row per product, Apple | Google cells; filtered, then sorted by `opts.sort` (default attention desc), then name. */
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
      production: newer(apple?.production ?? null, google?.production ?? null),
      latestTest: newer(apple?.latestTest?.slot ?? null, google?.latestTest?.slot ?? null),
      downloads: sumStat([apple, google], 'downloads'),
      active: sumStat([apple, google], 'active'),
    };
  });
  const sorter = SORTERS[opts.sort ?? 'attention'];
  return rows
    .filter((r) => !opts.attentionOnly || r.attention > 0)
    .filter((r) => matchesAvailability(r, opts.availability ?? 'all'))
    .sort((a, b) => sorter(a, b) || byName(a, b));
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
