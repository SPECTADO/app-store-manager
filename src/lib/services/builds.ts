import { eq } from 'drizzle-orm';
import { snapshots } from '@/db/schema';
import { GuardError } from '@/lib/actions/result';
import {
  type AppleBuildRow,
  EXPIRE_MAX_BUILDS,
  type PlayBuildRow,
  appleBuildRows,
  playBuildRows,
  protectedBuilds,
} from '@/lib/domain/build-usage';
import { db } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';
import type { AppleStore } from '@/lib/stores/apple/interface';
import type { GoogleStore } from '@/lib/stores/google/interface';
import { type BatchItemResult, type LoadedStoreApp, assertAdmin, loadStoreApp, runStoreBatch, storeFor } from './common';

/**
 * Builds lists and the admin bulk expire (design v2-rework §4.7). Expiry is irreversible, so the page and the guard
 * read the same two independent sources (the full inventory and the versions of a fresh release context) and build
 * the rows the same way: what the page marks as protected is what the guard refuses.
 */

export { EXPIRE_MAX_BUILDS };

function appleStoreOf(loaded: LoadedStoreApp): AppleStore {
  if (loaded.app.store !== 'apple') throw new GuardError('This is not an Apple app');
  return storeFor({ ...loaded, app: { ...loaded.app, store: 'apple' } });
}

function googleStoreOf(loaded: LoadedStoreApp): GoogleStore {
  if (loaded.app.store !== 'google') throw new GuardError('This is not a Google Play app');
  return storeFor({ ...loaded, app: { ...loaded.app, store: 'google' } });
}

/** Two fresh reads in parallel: inventory + release context versions; rows with the combined protection. */
async function readAppleBuildRows(store: AppleStore, appId: string): Promise<{ rows: AppleBuildRow[]; truncated: boolean }> {
  const [inventory, context] = await Promise.all([store.listBuilds(appId), store.getReleaseContext(appId)]);
  return { rows: appleBuildRows(inventory, protectedBuilds(context.versions)), truncated: inventory.truncated };
}

export async function getAppleBuilds(storeAppId: string): Promise<{ rows: AppleBuildRow[]; truncated: boolean }> {
  const loaded = await loadStoreApp(storeAppId);
  return readAppleBuildRows(appleStoreOf(loaded), loaded.app.storeRef);
}

export async function getPlayBuilds(storeAppId: string): Promise<PlayBuildRow[]> {
  const loaded = await loadStoreApp(storeAppId);
  const inventory = await googleStoreOf(loaded).listBuilds(loaded.app.storeRef);
  const labels = db().select().from(snapshots).where(eq(snapshots.storeAppId, storeAppId)).get()?.data?.google?.versionLabels ?? {};
  return playBuildRows(inventory, labels);
}

export interface ExpireAppleBuildsInput {
  storeAppId: string;
  buildIds: string[];
  /** the in-use builds the admin ticked "expire anyway" for; must be a subset of buildIds */
  confirmInUseIds: string[];
  /** `expire <N>` */
  confirm: string;
}

export function expireConfirmToken(count: number): string {
  return `expire ${count}`;
}

export const NOW_IN_USE = 'Now in use: review and confirm again';

/**
 * Admin only. One audit row per build (`apple.build.expire`); a refused build does not stop the others, a store
 * `auth` / `permission` / `rate_limited` failure skips the rest (runStoreBatch).
 */
export async function expireAppleBuilds(actor: Actor, input: ExpireAppleBuildsInput): Promise<BatchItemResult<string, void>[]> {
  assertAdmin(actor);
  const { buildIds, confirmInUseIds } = input;
  if (buildIds.length < 1 || buildIds.length > EXPIRE_MAX_BUILDS) {
    throw new GuardError(`Select 1 to ${EXPIRE_MAX_BUILDS} builds`);
  }
  if (new Set(buildIds).size !== buildIds.length) throw new GuardError('A build is listed twice');
  if (input.confirm !== expireConfirmToken(buildIds.length)) {
    throw new GuardError(`Type ${expireConfirmToken(buildIds.length)} to confirm`);
  }
  if (!confirmInUseIds.every((id) => buildIds.includes(id))) {
    throw new GuardError('Confirmed builds must be among the selected builds');
  }
  const confirmed = new Set(confirmInUseIds);

  return runStoreBatch({
    actor,
    storeAppId: input.storeAppId,
    store: 'apple',
    action: 'apple.build.expire',
    items: buildIds,
    prepare: async ({ loaded, store }) => {
      const { rows, truncated } = await readAppleBuildRows(store, loaded.app.storeRef);
      return { byId: new Map(rows.map((r) => [r.build.id, r])), truncated };
    },
    guard: (id, { byId }) => {
      const row = byId.get(id);
      if (!row) return 'Build not found';
      if (row.expire.refusal !== null) return row.expire.reason ?? 'This build cannot be expired';
      if (row.expire.confirmReasons.length > 0 && !confirmed.has(id)) return NOW_IN_USE;
      return null;
    },
    target: (id, _loaded, { byId }) => byId.get(id)?.label ?? id,
    params: (id, { byId }) => {
      const row = byId.get(id);
      return {
        buildId: id,
        version: row?.build.marketingVersion ?? null,
        buildNumber: row?.build.number ?? null,
        groups: row ? row.uses.filter((u) => u.kind === 'group').length : 0,
        confirmedInUse: confirmed.has(id) && (row?.expire.confirmReasons.length ?? 0) > 0,
      };
    },
    run: async (id, { store }) => {
      await store.expireBuild(id);
    },
  });
}
