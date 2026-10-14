import { Cron } from 'croner';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { backupTarget } from '@/db/schema';
import type { BackupTargetRow } from '@/db/schema';
import { recordAudit } from '@/lib/audit/audit';
import { decryptSecret, encryptSecret, envelopeMatchesKey } from '@/lib/crypto/secretbox';
import { db } from '@/lib/db';
import type { Actor } from '@/lib/domain/types';
import { isFiveFieldCron } from '@/lib/env';
import { redact } from '@/lib/log';
import type { FetchLike } from '@/lib/stores/http';
import { createS3Client, type S3Client } from './s3';

/**
 * The S3 backup target (docs/design/backup.md §3, ADR-0022): one `backup_target` row, edited on /admin/backup. The
 * secret access key is write-only. This module is the only reader of `secretEnc` and the second named caller of
 * decryptSecret besides stores/registry.ts (ARCHITECTURE.md §4).
 */

export const TARGET_ID = 'default';
export const DEFAULT_CRON = '0 3 * * 0';
export const DEFAULT_KEEP = 8;

export function backupTargetAad(): string {
  return `backup_target:${TARGET_ID}:secret`;
}

/** What pages see: no `secretEnc`. */
export interface BackupTargetView {
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  forcePathStyle: boolean;
  accessKeyId: string;
  hasSecret: boolean;
  /** the stored secret was encrypted with another master key (e.g. after restoring elsewhere): enter it again */
  secretKeyMismatch: boolean;
  /** bucket, key id and secret are set */
  configured: boolean;
  cron: string;
  keep: number;
  lastRunAt: number | null;
  lastStatus: 'ok' | 'error' | null;
  lastError: string | null;
  lastObjectKey: string | null;
  lastBytes: number | null;
  lastDurationMs: number | null;
  updatedAt: number | null;
}

function readRow(): BackupTargetRow | undefined {
  return db().select().from(backupTarget).where(eq(backupTarget.id, TARGET_ID)).get();
}

export function getTargetView(): BackupTargetView {
  const r = readRow();
  const hasSecret = Boolean(r?.secretEnc);
  return {
    enabled: r?.enabled ?? false,
    endpoint: r?.endpoint ?? '',
    region: r?.region ?? 'us-east-1',
    bucket: r?.bucket ?? '',
    prefix: r?.prefix ?? '',
    forcePathStyle: r?.forcePathStyle ?? false,
    accessKeyId: r?.accessKeyId ?? '',
    hasSecret,
    secretKeyMismatch: hasSecret && !envelopeMatchesKey(r!.secretEnc!),
    configured: Boolean(r?.bucket && r.accessKeyId && r.secretEnc),
    cron: r?.cron ?? DEFAULT_CRON,
    keep: r?.keep ?? DEFAULT_KEEP,
    lastRunAt: r?.lastRunAt?.getTime() ?? null,
    lastStatus: r?.lastStatus ?? null,
    lastError: r?.lastError ?? null,
    lastObjectKey: r?.lastObjectKey ?? null,
    lastBytes: r?.lastBytes ?? null,
    lastDurationMs: r?.lastDurationMs ?? null,
    updatedAt: r?.updatedAt?.getTime() ?? null,
  };
}

const trimmed = z.string().trim();

/**
 * Next run of a cron pattern (UTC), or null when croner rejects it ('0 25 * * *') or it never fires ('0 3 31 2 *').
 * The settings form uses it, so a saved pattern can always be scheduled.
 */
export function cronNextRun(pattern: string, from?: Date): number | null {
  if (!isFiveFieldCron(pattern)) return null;
  try {
    const job = new Cron(pattern, { paused: true, timezone: 'UTC' });
    const next = job.nextRun(from)?.getTime() ?? null;
    job.stop();
    return next;
  } catch {
    return null;
  }
}

export const targetSchema = z.object({
  enabled: z.boolean(),
  endpoint: trimmed.max(500).refine((v) => v === '' || /^https?:\/\/[^\s/]+/i.test(v), 'Enter an http(s) URL, or leave empty for AWS'),
  region: trimmed.min(1, 'Enter the region (e.g. eu-central-1; "auto" for R2)').max(64).regex(/^[a-z0-9-]+$/, 'Lowercase letters, digits and dashes'),
  bucket: trimmed
    .min(3, 'Enter the bucket name')
    .max(63)
    .regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/, 'Bucket names are lowercase letters, digits, dots and dashes'),
  prefix: trimmed
    .max(200)
    .refine((v) => !v.startsWith('/'), 'The prefix must not start with /')
    .transform((v) => (v === '' || v.endsWith('/') ? v : `${v}/`)),
  forcePathStyle: z.boolean(),
  accessKeyId: trimmed.min(1, 'Enter the access key id').max(256),
  /** '' keeps the stored secret */
  secretAccessKey: z.string().max(512),
  cron: trimmed.refine((v) => cronNextRun(v) !== null, 'A valid 5-field cron expression in UTC that fires, e.g. "0 3 * * 0"'),
  keep: z.coerce.number().int().min(1, 'Keep at least 1').max(1000),
});

export type TargetInput = z.input<typeof targetSchema>;
export type TargetSettings = z.output<typeof targetSchema>;

/** Saves the settings (the secret only when a new one is entered). Audited `backup.target_save`. */
export function saveTarget(actor: Actor, input: TargetSettings, now: () => number = Date.now): BackupTargetView {
  const existing = readRow();
  const { secretAccessKey, ...settings } = input;
  const newSecret = secretAccessKey.trim();
  if (!newSecret && !existing?.secretEnc) throw new TargetError('Enter the secret access key');
  const values = {
    ...settings,
    ...(newSecret ? { secretEnc: encryptSecret(newSecret, backupTargetAad()) } : {}),
    updatedById: actor.id,
    updatedAt: new Date(now()),
  };
  db()
    .insert(backupTarget)
    .values({ id: TARGET_ID, ...values })
    .onConflictDoUpdate({ target: backupTarget.id, set: values })
    .run();
  recordAudit(
    {
      actor,
      action: 'backup.target_save',
      target: `Backup target · ${settings.bucket}/${settings.prefix}`,
      params: { ...settings, keyChanged: Boolean(newSecret) },
    },
    { outcome: 'ok' },
    now,
  );
  return getTargetView();
}

/** A target that cannot be used yet; shown verbatim. */
export class TargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TargetError';
  }
}

export interface ResolvedTarget {
  client: S3Client;
  bucket: string;
  prefix: string;
  keep: number;
}

/** Builds the S3 client from the stored row (decrypts the secret). Throws TargetError when not configured. */
export function resolveTarget(opts: { fetch?: FetchLike } = {}): ResolvedTarget {
  const r = readRow();
  if (!r?.bucket || !r.accessKeyId || !r.secretEnc) throw new TargetError('The S3 backup target is not configured');
  let secretAccessKey: string;
  try {
    secretAccessKey = decryptSecret(r.secretEnc, backupTargetAad());
  } catch {
    throw new TargetError('The stored S3 secret cannot be read with this master key: enter it again');
  }
  const client = createS3Client(
    {
      endpoint: r.endpoint,
      region: r.region,
      bucket: r.bucket,
      forcePathStyle: r.forcePathStyle,
      accessKeyId: r.accessKeyId,
      secretAccessKey,
    },
    opts.fetch ? { fetch: opts.fetch } : {},
  );
  return { client, bucket: r.bucket, prefix: r.prefix, keep: r.keep };
}

/** Stores the outcome of an S3 backup run on the row (display: the page and the health card). */
export function recordRun(
  run: { at: number; ok: true; key: string; bytes: number; durationMs: number } | { at: number; ok: false; error: string; durationMs: number },
): void {
  db()
    .update(backupTarget)
    .set(
      run.ok
        ? { lastRunAt: new Date(run.at), lastStatus: 'ok', lastError: null, lastObjectKey: run.key, lastBytes: run.bytes, lastDurationMs: run.durationMs }
        : { lastRunAt: new Date(run.at), lastStatus: 'error', lastError: String(redact(run.error)).slice(0, 1000), lastDurationMs: run.durationMs },
    )
    .where(eq(backupTarget.id, TARGET_ID))
    .run();
}

/** Enabled + cron of the scheduled job, or null when it must not run. */
export function scheduleOf(): { cron: string } | null {
  const v = getTargetView();
  return v.enabled && v.configured && !v.secretKeyMismatch ? { cron: v.cron } : null;
}
