import type { AppleAppState, AppleBetaGroup, AppleBuild, AppleVersion } from '@/lib/stores/apple/types';
import type { GoogleAppState, PlaySummaries, PlayTrack } from '@/lib/stores/google/types';
import { classifyApple } from './classify-apple';
import { classifyGoogle } from './classify-google';
import { attentionCount } from './dashboard';
import type { StoreSnapshot } from './types';

/**
 * reclassify (sync.md §4, db-schema.md §5), pure: re-derives `entries`, `stage`, `channels` and `attention` of a stored
 * snapshot from its normalized state, with no store calls. Boot runs it (via FS's reclassifyAll) for every row with
 * an older schema version. A row the current code cannot read is reported, never thrown: the caller keeps its data
 * and marks the row `error` until the next sync rewrites it.
 */

export type ReclassifyResult =
  | { ok: true; snapshot: StoreSnapshot; attention: number }
  | { ok: false; reason: string };

/** The message the error row shows (db-schema.md §5). */
export const RECLASSIFY_FAILED_MESSAGE = 'snapshot format changed, waiting for next sync';

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const isStrOrNull = (v: unknown) => v === null || isStr(v);
const isArrOf = <T>(v: unknown, f: (x: unknown) => x is T): v is T[] => Array.isArray(v) && v.every(f);

function isVersion(v: unknown): v is AppleVersion {
  return isObj(v) && isStr(v.id) && isStr(v.versionString) && isStrOrNull(v.state) && isStr(v.createdDate) &&
    (v.build === null || (isObj(v.build) && isStr(v.build.id) && isStr(v.build.number))) &&
    (v.phased === null || (isObj(v.phased) && isStr(v.phased.id) && isStr(v.phased.state)));
}

function isBuild(v: unknown): v is AppleBuild {
  return isObj(v) && isStr(v.id) && isStr(v.number) && isStr(v.uploadedDate) && isStr(v.processingState) &&
    typeof v.expired === 'boolean' && isArrOf(v.groupIds, isStr) &&
    isStrOrNull(v.internalState) && isStrOrNull(v.externalState) &&
    (v.betaReview === null || (isObj(v.betaReview) && isStr(v.betaReview.state)));
}

function isGroup(v: unknown): v is AppleBetaGroup {
  return isObj(v) && isStr(v.id) && isStr(v.name) && typeof v.isInternal === 'boolean' &&
    typeof v.hasAccessToAllBuilds === 'boolean';
}

function isTrack(v: unknown): v is PlayTrack {
  return isObj(v) && isStr(v.track) && Array.isArray(v.releases) &&
    v.releases.every((r) => isObj(r) && isArrOf(r.versionCodes, isStr) && isStr(r.status));
}

function isSummaries(v: unknown): v is PlaySummaries {
  return isObj(v) && Object.values(v).every((s) =>
    isObj(s) ? isObj(s.error) : isArrOf(s, (x): x is Obj => isObj(x) && isArrOf(x.versionCodes, isStr) && isStr(x.lifecycle)));
}

function fail(reason: string): ReclassifyResult {
  return { ok: false, reason };
}

export function reclassify(data: unknown): ReclassifyResult {
  if (!isObj(data)) return fail('snapshot data is not an object');
  const { store, storeAppId, appRef } = data;
  if (!isStr(storeAppId) || !isStr(appRef)) return fail('snapshot has no storeAppId / appRef');
  const ctx = {
    app: { id: storeAppId },
    now: Date.parse(isStr(data.fetchedAt) ? data.fetchedAt : '') || 0,
    durationMs: typeof data.durationMs === 'number' ? data.durationMs : 0,
  };
  try {
    let snapshot: StoreSnapshot;
    if (store === 'apple') {
      const a = data.apple;
      if (!isObj(a) || !isArrOf(a.versions, isVersion) || !isArrOf(a.builds, isBuild) || !isArrOf(a.groups, isGroup)) {
        return fail('apple state unreadable');
      }
      const rl = a.rateLimit;
      const rateLimit: AppleAppState['rateLimit'] =
        isObj(rl) && typeof rl.limit === 'number' && typeof rl.remaining === 'number' ? { limit: rl.limit, remaining: rl.remaining } : null;
      // schema-1 groups lack the public-link fields (§3.6): default them so the rewritten row is fully typed
      const groups = a.groups.map((g) => ({
        ...g,
        publicLinkId: g.publicLinkId ?? null,
        publicLinkLimitEnabled: g.publicLinkLimitEnabled ?? false,
        publicLinkLimit: g.publicLinkLimit ?? null,
      }));
      snapshot = classifyApple({ appId: appRef, versions: a.versions, builds: a.builds, groups, rateLimit }, ctx);
    } else if (store === 'google') {
      const g = data.google;
      if (!isObj(g) || !isArrOf(g.tracks, isTrack) || !isSummaries(g.summaries)) return fail('google state unreadable');
      const versionLabels = isObj(g.versionLabels)
        ? Object.fromEntries(Object.entries(g.versionLabels).filter((e): e is [string, string] => isStr(e[1])))
        : {};
      const state: GoogleAppState = { packageName: appRef, tracks: g.tracks, summaries: g.summaries };
      // The stored labels are the carried-forward map: passing them as `prev` is idempotent.
      const prev = { google: { tracks: [], summaries: {}, reviewStateKnown: true, versionLabels } };
      snapshot = classifyGoogle(state, { ...ctx, prev });
    } else {
      return fail('unknown store');
    }
    // Keep the original read time verbatim (classify re-serializes it).
    if (isStr(data.fetchedAt)) snapshot.fetchedAt = data.fetchedAt;
    return { ok: true, snapshot, attention: attentionCount(snapshot.entries) };
  } catch (e) {
    return fail(`classification failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
