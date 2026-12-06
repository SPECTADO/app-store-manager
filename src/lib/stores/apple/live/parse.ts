import { z } from 'zod';
import type { AppleBetaGroup, AppleBuild } from '@/lib/stores/apple/types';
import { type JsonApiDocument, type Resource, indexIncluded, relId, relIds } from './client';
import { unexpectedResponse } from './errors';

/**
 * Shared App Store Connect parsing of the LIVE adapter (sparse fieldsets: every attribute optional). Used by
 * adapter.ts (sync and release reads), builds.ts and users.ts.
 */

export const str = z.string().nullish();
export const bool = z.boolean().nullish();
export const num = z.number().nullish();

export const buildAttrs = z.object({
  version: str,
  uploadedDate: str,
  expirationDate: str,
  expired: bool,
  processingState: str,
  buildAudienceType: str,
  usesNonExemptEncryption: bool,
});
export const preReleaseAttrs = z.object({ version: str });
export const buildBetaDetailAttrs = z.object({ internalBuildState: str, externalBuildState: str });
export const betaReviewAttrs = z.object({ betaReviewState: str, submittedDate: str });
export const groupAttrs = z.object({
  name: str,
  isInternalGroup: bool,
  hasAccessToAllBuilds: bool,
  publicLinkEnabled: bool,
  publicLink: str,
  publicLinkId: str,
  publicLinkLimitEnabled: bool,
  publicLinkLimit: num,
});

export function attrs<S extends z.ZodType>(schema: S, r: Resource, op: string): z.output<S> {
  const parsed = schema.safeParse(r.attributes ?? {});
  if (!parsed.success) throw unexpectedResponse(op, `${r.type} ${r.id}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  return parsed.data;
}

export function oneOf<T extends string>(value: string | null | undefined, allowed: readonly T[]): T | null {
  return allowed.find((a) => a === value) ?? null;
}

export const AUDIENCES = ['INTERNAL_ONLY', 'APP_STORE_ELIGIBLE'] as const;

export type Included = Map<string, Resource>;

export const lookup = (inc: Included, type: string, id: string | null) => (id ? inc.get(`${type}:${id}`) : undefined);

export function normalizeBuild(r: Resource, inc: Included, op: string): AppleBuild {
  const a = attrs(buildAttrs, r, op);
  const pre = lookup(inc, 'preReleaseVersions', relId(r, 'preReleaseVersion'));
  const detailRes = lookup(inc, 'buildBetaDetails', relId(r, 'buildBetaDetail'));
  const reviewRes = lookup(inc, 'betaAppReviewSubmissions', relId(r, 'betaAppReviewSubmission'));
  const detail = detailRes ? attrs(buildBetaDetailAttrs, detailRes, op) : null;
  const review = reviewRes ? attrs(betaReviewAttrs, reviewRes, op) : null;
  return {
    id: r.id,
    number: a.version ?? '',
    marketingVersion: (pre ? attrs(preReleaseAttrs, pre, op).version : null) ?? null,
    uploadedDate: a.uploadedDate ?? '',
    expirationDate: a.expirationDate ?? null,
    expired: a.expired ?? false,
    processingState: a.processingState ?? 'UNKNOWN',
    audience: oneOf(a.buildAudienceType, AUDIENCES),
    usesNonExemptEncryption: a.usesNonExemptEncryption ?? null,
    internalState: detail?.internalBuildState ?? null,
    externalState: detail?.externalBuildState ?? null,
    betaReview: review?.betaReviewState ? { state: review.betaReviewState, submittedDate: review.submittedDate ?? null } : null,
    groupIds: relIds(r, 'betaGroups'),
  };
}

export function normalizeBuilds(doc: JsonApiDocument, op: string): AppleBuild[] {
  const inc = indexIncluded(doc.included);
  return doc.data.map((r) => normalizeBuild(r, inc, op));
}

export function normalizeGroup(r: Resource, op: string): AppleBetaGroup {
  const a = attrs(groupAttrs, r, op);
  return {
    id: r.id,
    name: a.name ?? '',
    isInternal: a.isInternalGroup ?? false,
    hasAccessToAllBuilds: a.hasAccessToAllBuilds ?? false,
    publicLinkEnabled: a.publicLinkEnabled ?? false,
    publicLink: a.publicLink ?? null,
    publicLinkId: a.publicLinkId ?? null,
    publicLinkLimitEnabled: a.publicLinkLimitEnabled ?? false,
    publicLinkLimit: a.publicLinkLimit ?? null,
  };
}
