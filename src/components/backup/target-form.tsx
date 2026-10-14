'use client';

import { useActionState } from 'react';
import { saveTargetAction } from '@/app/(app)/admin/backup/actions';
import { Checkbox } from '@/components/ui/checkbox';
import { Field } from '@/components/ui/field';
import { FormMessage } from '@/components/ui/form-message';
import { Input } from '@/components/ui/input';
import { SubmitButton } from '@/components/ui/submit-button';
import { idleResult } from '@/lib/actions/result';
import type { BackupTargetView } from '@/lib/backup/target';

/** S3 target settings (docs/design/backup.md §3). The secret is write-only: empty keeps the stored one. */
export function TargetForm({ target }: { target: BackupTargetView }) {
  const [result, dispatch] = useActionState(saveTargetAction, idleResult);
  const errors = result.ok ? {} : (result.error.fieldErrors ?? {});
  return (
    <form action={dispatch} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field htmlFor="bk-endpoint" label="Endpoint" error={errors.endpoint} hint="Empty for AWS. R2: https://<account>.r2.cloudflarestorage.com · MinIO: http://minio:9000">
          <Input id="bk-endpoint" name="endpoint" defaultValue={target.endpoint} placeholder="https://s3.eu-central-1.amazonaws.com" autoComplete="off" spellCheck={false} />
        </Field>
        <Field htmlFor="bk-region" label="Region" error={errors.region} hint='e.g. eu-central-1; "auto" for R2'>
          <Input id="bk-region" name="region" defaultValue={target.region} autoComplete="off" spellCheck={false} />
        </Field>
        <Field htmlFor="bk-bucket" label="Bucket" error={errors.bucket}>
          <Input id="bk-bucket" name="bucket" defaultValue={target.bucket} autoComplete="off" spellCheck={false} />
        </Field>
        <Field htmlFor="bk-prefix" label="Prefix" error={errors.prefix} hint="Folder inside the bucket, e.g. store-manager/">
          <Input id="bk-prefix" name="prefix" defaultValue={target.prefix} autoComplete="off" spellCheck={false} />
        </Field>
        <Field htmlFor="bk-key" label="Access key id" error={errors.accessKeyId}>
          <Input id="bk-key" name="accessKeyId" defaultValue={target.accessKeyId} autoComplete="off" spellCheck={false} className="font-mono text-xs" />
        </Field>
        <Field
          htmlFor="bk-secret"
          label="Secret access key"
          error={errors.secretAccessKey}
          hint={target.hasSecret ? 'Stored. Leave empty to keep it.' : 'Needs PutObject, GetObject, ListBucket and DeleteObject on the prefix.'}
        >
          <Input id="bk-secret" name="secretAccessKey" type="password" placeholder={target.hasSecret ? '••••••••' : ''} autoComplete="new-password" />
        </Field>
        <Field htmlFor="bk-cron" label="Schedule (cron, UTC)" error={errors.cron} hint="Default 0 3 * * 0 = Sundays 03:00 UTC">
          <Input id="bk-cron" name="cron" defaultValue={target.cron} autoComplete="off" spellCheck={false} className="font-mono text-xs" />
        </Field>
        <Field htmlFor="bk-keep" label="Keep newest" error={errors.keep} hint="Older backups under the prefix are deleted after each upload">
          <Input id="bk-keep" name="keep" type="number" min={1} max={1000} defaultValue={target.keep} />
        </Field>
      </div>
      <div className="flex flex-wrap gap-6">
        <Checkbox name="forcePathStyle" defaultChecked={target.forcePathStyle} label="Path-style URLs (MinIO, most self-hosted)" />
        <Checkbox name="enabled" defaultChecked={target.enabled} label="Scheduled backups on" />
      </div>
      <div>
        <SubmitButton pendingLabel="Saving…">Save settings</SubmitButton>
      </div>
      <FormMessage result={result} />
    </form>
  );
}
