import type { AppleSubmission } from './types';

/**
 * The pure rules of `submitForReview` (store-adapter.md §1.1), shared by LIVE and MOCK so their refusals match.
 *
 * Apple allows two submissions per platform under review at a time: one that includes an app version and one
 * with only non-version items (in-app events, custom product pages, …; research gap fill, review submission
 * lifecycle). Only the first kind blocks a version submission, so only it is refused on.
 */

export const SUBMIT_REFUSALS = {
  settling: 'The previous submission is still settling: wait and refresh',
  inReview: 'Already in review',
  unresolved: 'Resolve the rejected items first',
} as const;

const liveItems = (s: AppleSubmission) => s.items.filter((i) => i.state !== 'REMOVED');

/** Does the submission include an app version (appStoreVersionForReview, or a live item linked to a version)? */
export function holdsAppVersion(s: AppleSubmission): boolean {
  return s.versionId !== null || liveItems(s).some((i) => i.versionId !== null);
}

/** Does this submission already hold an item for the version? */
export function holdsVersion(s: AppleSubmission, versionId: string): boolean {
  const live = liveItems(s);
  return live.some((i) => i.versionId === versionId) || (s.versionId === versionId && live.length > 0);
}

/**
 * The refusal for the open submissions of the app, or null. CANCELING / COMPLETING refuses whatever the
 * submission holds (the stage shows "settling" for any of them); in review and unresolved refuse only for a
 * submission that includes an app version.
 */
export function submitRefusal(open: AppleSubmission[]): string | null {
  if (open.some((s) => s.state === 'CANCELING' || s.state === 'COMPLETING')) return SUBMIT_REFUSALS.settling;
  const versionSubs = open.filter(holdsAppVersion);
  if (versionSubs.some((s) => s.state === 'WAITING_FOR_REVIEW' || s.state === 'IN_REVIEW')) return SUBMIT_REFUSALS.inReview;
  if (versionSubs.some((s) => s.state === 'UNRESOLVED_ISSUES')) return SUBMIT_REFUSALS.unresolved;
  return null;
}

export function foreignItemsMessage(count: number): string {
  return (
    `The draft submission also holds ${count} item(s) that are not an app version (in-app events, custom product ` +
    'pages, …): submit or remove them in App Store Connect first'
  );
}

export type DraftChoice = { draft: AppleSubmission | null } | { refusal: string };

/**
 * Which READY_FOR_REVIEW draft to reuse (`draft: null` = create a new submission). `drafts` must carry each item's
 * appStoreVersion linkage: an item without one is a non-version item. Submitting a draft submits every item in it,
 * so a draft that holds non-version items is never reused: a draft that holds only such items is left alone (the
 * version goes into a new submission), and one that also holds this version is refused, naming the count.
 */
export function chooseDraft(drafts: AppleSubmission[], versionId: string): DraftChoice {
  const ready = drafts.filter((s) => s.state === 'READY_FOR_REVIEW');
  const foreign = (s: AppleSubmission) => liveItems(s).filter((i) => i.versionId === null).length;
  const holding = ready.find((s) => holdsVersion(s, versionId));
  if (holding) {
    const n = foreign(holding);
    return n > 0 ? { refusal: foreignItemsMessage(n) } : { draft: holding };
  }
  return { draft: ready.find((s) => foreign(s) === 0) ?? null };
}
