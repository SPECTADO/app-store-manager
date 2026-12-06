import type { AppleBuildRow, AppleBuildUse, BuildListState } from '@/lib/domain/build-usage';
import type { Tone } from '@/components/ui/badge';
import type { ActionResultItem } from '@/lib/actions/result';

/** Pure view helpers of the builds screens (design v2-rework §4.7). */

export const EXPIRY_WARNING = 'Expiry cannot be undone. Testers lose access to these builds.';

const STATE_META: Record<BuildListState, { label: string; tone: Tone }> = {
  valid: { label: 'Processed', tone: 'success' },
  processing: { label: 'Processing', tone: 'info' },
  invalid: { label: 'Invalid', tone: 'danger' },
  failed: { label: 'Failed', tone: 'danger' },
  expired: { label: 'Expired', tone: 'neutral' },
};

export function buildStateMeta(state: BuildListState): { label: string; tone: Tone } {
  return STATE_META[state];
}

/** One line per use of a build. */
export function usedByText(use: AppleBuildUse): string {
  switch (use.kind) {
    case 'store_version':
      return `Version ${use.versionString} (${use.role === 'past' ? 'past' : use.role.replace('_', ' ')})`;
    case 'group':
      return `${use.internal ? 'Internal' : 'External'} group ${use.name}${use.viaAllBuilds ? ' (all builds)' : ''}`;
    case 'beta_review':
      return `Beta App Review: ${use.state}`;
  }
}

export function isInUse(row: AppleBuildRow): boolean {
  return row.expire.refusal === null && row.expire.confirmReasons.length > 0;
}

/** Rows the admin may select: no refusal. */
export function isSelectable(row: AppleBuildRow): boolean {
  return row.expire.refusal === null;
}

/** Label of a build id for the result table; the id itself when the row is gone. */
export function resultLabel(rows: readonly AppleBuildRow[], id: string): string {
  return rows.find((r) => r.build.id === id)?.label ?? id;
}

export function describeItems(rows: readonly AppleBuildRow[], items: readonly ActionResultItem[]): ActionResultItem[] {
  return items.map((i) => ({ ...i, label: resultLabel(rows, i.label) }));
}
