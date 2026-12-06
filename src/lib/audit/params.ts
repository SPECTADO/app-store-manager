import type { AuditAction } from '@/lib/domain/types';
import { redact } from '@/lib/log';

/**
 * Per-action allow-lists for audit `params` (db-schema.md §2, security.md §8): ids, version strings, versionCodes,
 * track names, fractions, op names and `superseded` labels. Free text (release notes), secrets and tester emails
 * are not listed, so they cannot reach the audit log through params. Tester and store-user emails go into `target`
 * (no key may match /email|username|firstName|lastName/i, design v2-rework §6.2).
 */
export const AUDIT_PARAM_KEYS: Record<AuditAction, readonly string[]> = {
  'user.invite': ['role'],
  'user.reinvite': [],
  'user.role_change': ['from', 'to'],
  'user.disable': [],
  'user.enable': [],
  'user.sessions_revoke': ['count'],
  'account.create': ['store', 'label', 'keyIdentity', 'issuerId', 'gcsBucketId'],
  'account.secret_replace': ['store', 'keyIdentity', 'newKeyIdentity'],
  'account.rename': ['from', 'to'],
  'account.delete': ['store', 'label', 'keyIdentity'],
  'account.bucket_set': ['from', 'to'],
  'account.developer_id_set': ['from', 'to'],
  'product.create': ['name'],
  'product.rename': ['from', 'to'],
  'product.delete': ['name'],
  'product.link_app': ['store', 'storeRef', 'bundleId', 'name', 'storeAccountId'],
  'product.unlink_app': ['store', 'storeRef', 'name'],
  'app.managed_publishing_set': ['value'],
  'apple.tf.build_add': ['buildId', 'version', 'buildNumber', 'groupId', 'groupName', 'steps', 'betaReview'],
  'apple.tf.build_remove': ['buildId', 'version', 'buildNumber', 'groupId', 'groupName'],
  'apple.tf.beta_review_submit': ['buildId', 'version', 'buildNumber'],
  'apple.tf.encryption_declare': ['buildId', 'version', 'buildNumber', 'usesNonExemptEncryption'],
  'apple.tf.tester_add': ['groupId', 'groupName', 'testerId'],
  'apple.tf.tester_remove': ['groupId', 'groupName', 'testerId'],
  'apple.tf.public_link_set': ['groupId', 'groupName', 'enabled', 'limitEnabled', 'limit'],
  'apple.build.expire': ['buildId', 'version', 'buildNumber', 'groups', 'confirmedInUse'],
  'apple.release.draft_save': ['versionId', 'versionString', 'releaseType', 'buildId', 'phased', 'steps'],
  'apple.release.submit': ['versionId', 'versionString', 'buildId'],
  'apple.release.cancel_review': ['versionId', 'versionString'],
  'apple.release.resubmit': ['versionId', 'versionString', 'buildId'],
  'apple.release.item_remove': ['versionId', 'versionString', 'itemId', 'itemType'],
  'apple.release.release': ['versionId', 'versionString'],
  'apple.release.phased_set': ['versionId', 'versionString', 'op'],
  // submissionId, reused and the id of a created version are in `progress`, not params (design v2-rework §6.1)
  'apple.release.send': ['versionId', 'versionString', 'buildId', 'buildNumber', 'releaseType', 'phased', 'steps'],
  // store-account users (ADR-0025): users are addressed by id; emails only in `target` (design v2-rework §6.2)
  'apple.user.invite': ['roles', 'allAppsVisible', 'provisioningAllowed', 'visibleAppIds'],
  'apple.user.update': ['userId', 'rolesFrom', 'rolesTo', 'allAppsVisible', 'provisioningAllowed', 'visibleAppIds'],
  'apple.user.remove': ['userId', 'roles'],
  'apple.user.invitation_cancel': ['invitationId', 'roles'],
  'apple.stats.setup': ['appId', 'mode', 'trigger'],
  'google.track.promote': ['track', 'versionCode', 'versionCodes', 'status', 'userFraction', 'releaseName', 'superseded'],
  'google.release.submit': ['track', 'versionCode', 'versionCodes', 'status', 'mode', 'fraction', 'releaseName', 'superseded'],
  'google.release.rollout': ['track', 'versionCodes', 'op', 'from', 'to', 'fraction', 'percent', 'superseded'],
  'google.user.invite': ['developerId', 'permissions', 'grantPackages', 'steps'],
  'google.user.update': ['developerId', 'permissionsFrom', 'permissionsTo'],
  'google.user.remove': ['developerId'],
  'google.grant.set': ['developerId', 'packageName', 'op', 'permissions'],
  // the stored join link URL is not a param: an internal-test link carries a join token (design v2-rework §6.2)
  'google.link.set': ['track', 'cleared'],
  'mock.advance_review': ['versionId', 'result', 'seconds'],
  'backup.download': ['file', 'bytes'],
  'backup.upload': ['key', 'bytes', 'trigger', 'deleted'],
  'backup.restore': ['source', 'key', 'file', 'createdAt', 'appVersion', 'migrations', 'safetyCopy'],
  'backup.target_save': ['enabled', 'endpoint', 'region', 'bucket', 'prefix', 'forcePathStyle', 'accessKeyId', 'cron', 'keep', 'keyChanged'],
  'backup.target_test': ['bucket', 'prefix'],
};

/** Keeps only the allow-listed keys, then runs the log redactor over the remaining values. */
export function filterParams(action: AuditAction, params: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!params) return {};
  const allowed = new Set(AUDIT_PARAM_KEYS[action]);
  const kept: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (allowed.has(key) && value !== undefined) kept[key] = value;
  }
  return redact(kept) as Record<string, unknown>;
}
