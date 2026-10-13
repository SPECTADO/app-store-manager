import type { AppleReleaseContext } from '@/lib/stores/apple/types';
import { REPLACED, RFD, deriveAppleStage, versionState } from './release-stage';
import type { ApplePendingStage } from './types';

/**
 * planAppleDraft (domain-model.md §5.1 rules), pure: turns the wizard form into the minimal ordered step list,
 * computed from a fresh release context. Re-running after a partial failure yields only the remaining steps.
 */

export interface AppleDraftInput {
  versionString: string;
  releaseType: 'MANUAL' | 'AFTER_APPROVAL';
  /** the build to attach; omitted / null = leave as is */
  buildId?: string | null;
  /** plain text copied to every locale; omitted / empty = leave as is */
  whatsNew?: string | null;
  /**
   * the What's New text the form was prefilled with (one locale's existing note). When `whatsNew` equals it, the
   * user did not edit the field: the text then only fills blank locales and never overwrites another locale's
   * different note. Omitted = no prefill known (every differing locale is overwritten).
   */
  whatsNewPrefill?: string | null;
  phased: boolean;
}

/** `versionId: null` = the version created by the preceding `createVersion` step (the executor substitutes it). */
export type AppleDraftStep =
  | { op: 'createVersion'; versionString: string; releaseType: 'MANUAL' | 'AFTER_APPROVAL'; buildId?: string }
  | { op: 'updateVersion'; versionId: string; patch: { versionString?: string; releaseType?: 'MANUAL' | 'AFTER_APPROVAL' } }
  | { op: 'setVersionBuild'; versionId: string; buildId: string }
  | { op: 'setWhatsNew'; versionId: string | null; text: string }
  | { op: 'enablePhasedRelease'; versionId: string | null }
  | { op: 'disablePhasedRelease'; phasedId: string };

export interface AppleDraftPlan {
  /** the reused editable version; null when a new version is created */
  versionId: string | null;
  steps: AppleDraftStep[];
  /** whatsNew was given but cannot be set: the app's first version (no live history) */
  whatsNewSkipped: boolean;
}

export class AppleDraftPlanError extends Error {
  constructor(readonly stage: ApplePendingStage | null) {
    super(`The version cannot be edited in stage ${stage ?? 'unknown'}`);
    this.name = 'AppleDraftPlanError';
  }
}

/** Stages in which saveDraft is allowed (domain-model.md §5.1). */
const EDITABLE: readonly (ApplePendingStage | null)[] = ['none', 'draft', 'ready_for_review', 'unresolved'];

/** Substitutes the created version's id into a step that targets it. */
export function resolveStepVersion(versionId: string | null, createdId: string | null): string {
  const id = versionId ?? createdId;
  if (!id) throw new Error('planAppleDraft: step targets a created version, but none was created');
  return id;
}

/** Compares notes as the form posts them: a textarea submits CRLF line breaks, the store returns LF. */
function sameNote(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? '').replace(/\r\n/g, '\n') === (b ?? '').replace(/\r\n/g, '\n');
}

export function planAppleDraft(context: AppleReleaseContext, desired: AppleDraftInput): AppleDraftPlan {
  const stage = deriveAppleStage({ versions: context.versions, submissions: context.submissions });
  if (!EDITABLE.includes(stage.pending)) throw new AppleDraftPlanError(stage.pending);

  // whatsNew is disabled on an app's first version (no version was ever live).
  const hasLiveHistory =
    context.hasLiveHistory || context.versions.some((v) => [RFD, REPLACED].includes(versionState(v)));
  const text = desired.whatsNew ?? '';
  const wantsWhatsNew = text.trim() !== '';
  const whatsNewSkipped = wantsWhatsNew && !hasLiveHistory;
  const buildId = desired.buildId ?? null;
  const steps: AppleDraftStep[] = [];

  const editable = stage.pending === 'none' ? null : stage.version;
  if (!editable) {
    steps.push({
      op: 'createVersion',
      versionString: desired.versionString,
      releaseType: desired.releaseType,
      ...(buildId ? { buildId } : {}),
    });
    if (wantsWhatsNew && hasLiveHistory) steps.push({ op: 'setWhatsNew', versionId: null, text });
    if (desired.phased) steps.push({ op: 'enablePhasedRelease', versionId: null });
    return { versionId: null, steps, whatsNewSkipped };
  }

  const patch: { versionString?: string; releaseType?: 'MANUAL' | 'AFTER_APPROVAL' } = {};
  if (editable.versionString !== desired.versionString) patch.versionString = desired.versionString;
  if (editable.releaseType !== desired.releaseType) patch.releaseType = desired.releaseType;
  if (Object.keys(patch).length > 0) steps.push({ op: 'updateVersion', versionId: editable.id, patch });

  if (buildId && editable.build?.id !== buildId) steps.push({ op: 'setVersionBuild', versionId: editable.id, buildId });

  if (wantsWhatsNew && hasLiveHistory) {
    // Localizations are those of the editable version; a locale without the text needs the PATCH (which the
    // adapter sends to every such locale).
    const locs = context.localizations;
    const differing = locs.filter((l) => !sameNote(l.whatsNew, text));
    // An unedited prefill must not replace other locales' localized notes; it may still fill blank locales.
    const untouched = desired.whatsNewPrefill != null && sameNote(text, desired.whatsNewPrefill);
    const overwritesNote = differing.some((l) => (l.whatsNew ?? '') !== '');
    if (locs.length === 0 || (differing.length > 0 && !(untouched && overwritesNote))) {
      steps.push({ op: 'setWhatsNew', versionId: editable.id, text });
    }
  }

  const phased = editable.phased;
  if (desired.phased && !phased) steps.push({ op: 'enablePhasedRelease', versionId: editable.id });
  // Disabling is a DELETE, sent only while INACTIVE.
  if (!desired.phased && phased?.state === 'INACTIVE') steps.push({ op: 'disablePhasedRelease', phasedId: phased.id });

  return { versionId: editable.id, steps, whatsNewSkipped };
}
