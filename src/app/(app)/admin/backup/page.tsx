import Link from 'next/link';
import { RestoreUpload } from '@/components/backup/restore-upload';
import { S3Buttons } from '@/components/backup/s3-buttons';
import { TargetForm } from '@/components/backup/target-form';
import { formatBytes, formatDuration } from '@/components/health/format';
import { ConfirmAction } from '@/components/product/confirm-action';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { buttonClass } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { RelativeTime, currentTime } from '@/components/ui/relative-time';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import { requireAdmin } from '@/lib/auth/guards';
import { RESTORE_TOKEN } from '@/lib/backup/constants';
import { S3Error } from '@/lib/backup/s3';
import { type S3Backup, listS3Backups } from '@/lib/backup/service';
import { TargetError, getTargetView } from '@/lib/backup/target';
import { runtime } from '@/lib/runtime';
import { restoreFromS3Action } from './actions';

export const dynamic = 'force-dynamic';

/** On-demand S3 listing (never cached, like the other on-demand store reads, ADR-0015). */
async function loadS3(configured: boolean): Promise<{ backups: S3Backup[]; error: string | null }> {
  if (!configured) return { backups: [], error: null };
  try {
    return { backups: await listS3Backups(), error: null };
  } catch (e) {
    if (e instanceof S3Error || e instanceof TargetError) return { backups: [], error: e.message };
    throw e;
  }
}

export default async function BackupPage({ searchParams }: { searchParams: Promise<{ restored?: string }> }) {
  await requireAdmin();
  const { restored } = await searchParams;
  const target = getTargetView();
  const s3 = await loadS3(target.configured && !target.secretKeyMismatch);
  const now = currentTime();
  const nextRun = runtime().backup.nextRun;
  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">Backup &amp; restore</h1>
      {restored ? <Alert tone="success">The database was restored. A copy of the previous state was kept next to the database file.</Alert> : null}
      <Alert tone="info">
        A backup holds the whole database: users, store accounts, products, snapshots, stats, icons and the audit log. It is
        encrypted with the master key (<code>STORE_MANAGER_MASTER_KEY</code>), and restoring needs that same key. Keep the key
        somewhere other than the backups.
      </Alert>

      <Card>
        <CardHeader title="Download" />
        <CardBody>
          <a href="/admin/backup/download" className={buttonClass('primary')} download>
            Download backup
          </a>
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="S3 backups"
          actions={
            target.enabled && target.configured ? (
              <Badge tone="success">scheduled</Badge>
            ) : (
              <Badge tone="neutral">not scheduled</Badge>
            )
          }
        />
        <CardBody className="space-y-4">
          <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
            <div className="flex justify-between gap-4">
              <dt className="text-gray-600">Last run</dt>
              <dd>
                {target.lastRunAt ? (
                  <>
                    <RelativeTime value={target.lastRunAt} now={now} />{' '}
                    {target.lastStatus === 'ok' ? <Badge tone="success">ok</Badge> : <Badge tone="danger">failed</Badge>}
                  </>
                ) : (
                  'never'
                )}
              </dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-gray-600">Next run</dt>
              <dd>{nextRun ? <RelativeTime value={nextRun} now={now} /> : 'n/a'}</dd>
            </div>
            {target.lastStatus === 'ok' ? (
              <div className="flex justify-between gap-4">
                <dt className="text-gray-600">Last size</dt>
                <dd>{`${formatBytes(target.lastBytes)} in ${formatDuration(target.lastDurationMs)}`}</dd>
              </div>
            ) : null}
          </dl>
          {target.lastStatus === 'error' && target.lastError ? <Alert tone="danger">{target.lastError}</Alert> : null}
          {target.secretKeyMismatch ? (
            <Alert tone="warning">The stored S3 secret was encrypted with another master key. Enter it again below.</Alert>
          ) : null}
          <S3Buttons disabled={!target.configured || target.secretKeyMismatch} />
          {s3.error ? <Alert tone="danger">Listing the bucket failed: {s3.error}</Alert> : null}
          {target.configured && !s3.error ? (
            s3.backups.length === 0 ? (
              <p className="text-sm text-gray-600">No backups under this prefix yet.</p>
            ) : (
              <Table>
                <THead>
                  <Tr>
                    <Th>Backup</Th>
                    <Th>Uploaded</Th>
                    <Th>Size</Th>
                    <Th />
                  </Tr>
                </THead>
                <TBody>
                  {s3.backups.map((b) => (
                    <Tr key={b.key}>
                      <Td className="font-mono text-xs">{b.name}</Td>
                      <Td>
                        <RelativeTime value={b.lastModified} now={now} />
                      </Td>
                      <Td>{formatBytes(b.size)}</Td>
                      <Td className="text-right">
                        <ConfirmAction
                          action={restoreFromS3Action}
                          triggerLabel="Restore"
                          triggerVariant="secondary"
                          title="Restore this backup?"
                          confirmLabel="Restore"
                          confirmVariant="danger"
                          mode="c2"
                          token={RESTORE_TOKEN}
                          fields={{ key: b.key }}
                        >
                          <RestoreWarning name={b.name} />
                        </ConfirmAction>
                      </Td>
                    </Tr>
                  ))}
                </TBody>
              </Table>
            )
          ) : null}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Restore from file" />
        <CardBody className="space-y-3">
          <RestoreWarning />
          <RestoreUpload />
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="S3 target" />
        <CardBody>
          <TargetForm target={target} />
        </CardBody>
      </Card>
      <p className="text-xs text-gray-500">
        Every backup, restore and settings change is recorded in the <Link className="text-blue-700 hover:underline" href="/audit">audit log</Link>.
      </p>
    </div>
  );
}

function RestoreWarning({ name }: { name?: string }) {
  return (
    <div className="space-y-1 text-sm text-gray-800">
      <p>
        {name ? (
          <>
            Replaces the <strong>whole database</strong> with <code className="font-mono text-xs">{name}</code>.
          </>
        ) : (
          <>
            Replaces the <strong>whole database</strong> with the uploaded backup.
          </>
        )}{' '}
        Changes made since that backup are lost. Users, sessions and the S3 settings come from the backup too, so you may have to sign in again.
      </p>
      <p className="text-gray-600">Sync pauses while the restore runs. A copy of the current database is kept next to the database file (pre-restore-…).</p>
    </div>
  );
}
