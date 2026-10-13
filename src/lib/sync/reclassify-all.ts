import { eq, lt } from 'drizzle-orm';
import { snapshots, storeApps } from '@/db/schema';
import { RECLASSIFY_FAILED_MESSAGE, reclassify } from '@/lib/domain/reclassify';
import { SNAPSHOT_SCHEMA } from '@/lib/domain/types';
import type { SnapshotError } from '@/lib/domain/types';
import { db } from '@/lib/db';
import { log } from '@/lib/log';

export interface ReclassifyAllResult {
  rewritten: number;
  failed: number;
}

/**
 * Boot step (db-schema.md §5): every snapshot row with an older `schemaVersion` gets `entries`, `stage` and
 * `attention` re-derived from its stored normalized state (no store calls), all in one transaction. A row the
 * current code cannot read keeps its data and becomes `status='error'` (kind `internal`) until the next sync
 * rewrites it. Rows at the current version are untouched.
 */
export function reclassifyAll(now: () => number = Date.now): ReclassifyAllResult {
  const result: ReclassifyAllResult = { rewritten: 0, failed: 0 };
  db().transaction((tx) => {
    const rows = tx
      .select({ row: snapshots, store: storeApps.store })
      .from(snapshots)
      .innerJoin(storeApps, eq(snapshots.storeAppId, storeApps.id))
      .where(lt(snapshots.schemaVersion, SNAPSHOT_SCHEMA))
      .all();
    for (const { row, store } of rows) {
      if (row.data === null) continue; // nothing to re-derive; the next sync writes the row
      const r = reclassify(row.data);
      if (r.ok) {
        tx.update(snapshots)
          .set({ data: r.snapshot, schemaVersion: SNAPSHOT_SCHEMA, attention: r.attention })
          .where(eq(snapshots.storeAppId, row.storeAppId))
          .run();
        result.rewritten += 1;
      } else {
        const error: SnapshotError = {
          // db-schema.md §5 asks for kind `internal`, which SnapshotError's StoreErrorKind union does not list
          kind: 'internal' as unknown as SnapshotError['kind'],
          store,
          op: 'reclassify',
          message: RECLASSIFY_FAILED_MESSAGE,
          details: [{ detail: r.reason }],
          at: now(),
        };
        tx.update(snapshots).set({ status: 'error', error }).where(eq(snapshots.storeAppId, row.storeAppId)).run();
        result.failed += 1;
      }
    }
  });
  if (result.rewritten + result.failed > 0) log.info('reclassified snapshots', { ...result });
  return result;
}
