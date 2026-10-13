import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { RelativeTime } from '@/components/ui/relative-time';
import type { SystemHealth } from '@/lib/services/health';
import { formatBytes, formatDuration } from './format';

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-1.5 text-sm">
      <dt className="text-gray-600">{label}</dt>
      <dd className="text-right text-gray-900">{children}</dd>
    </div>
  );
}

export function SystemCard({ system, now }: { system: SystemHealth; now: number }) {
  const s = system.scheduler;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader title="System" />
        <CardBody className="space-y-3">
          <dl className="divide-y divide-gray-100">
            <Row label="Version">{system.appVersion}</Row>
            <Row label="Store mode">
              <Badge tone={system.storeMode === 'live' ? 'info' : 'warning'}>{system.storeMode}</Badge>
            </Row>
            <Row label="Database file">{formatBytes(system.dbFileBytes)}</Row>
            <Row label="WAL file">{formatBytes(system.walBytes)}</Row>
            <Row label="Migrations applied">
              {system.migrationsApplied}
              {system.migrationsPending > 0 ? ` (${system.migrationsPending} pending)` : ''}
            </Row>
            <Row label="Master key">
              {system.keyMismatchAccounts === 0 ? (
                <Badge tone="success">all secrets match</Badge>
              ) : (
                <Badge tone="danger">{system.keyMismatchAccounts} not readable</Badge>
              )}
            </Row>
          </dl>
          {system.keyMismatchAccounts > 0 ? (
            <Alert tone="danger">
              {system.keyMismatchAccounts} account{system.keyMismatchAccounts === 1 ? ' is' : 's are'} encrypted with a
              different key. Restore that master key, or replace the secret of each account.
            </Alert>
          ) : null}
          {system.trustProxyWarning ? (
            <Alert tone="warning">
              TRUST_PROXY is off: login throttling is per email only. Set TRUST_PROXY=true when a reverse proxy sets
              X-Forwarded-For.
            </Alert>
          ) : null}
        </CardBody>
      </Card>
      <Card>
        <CardHeader
          title="Scheduler"
          actions={
            <Badge tone={s.enabled ? (s.running ? 'info' : 'success') : 'neutral'}>
              {s.enabled ? (s.running ? 'running now' : 'idle') : 'disabled'}
            </Badge>
          }
        />
        <CardBody>
          <dl className="divide-y divide-gray-100">
            <Row label="Interval">{s.enabled ? `every ${system.syncIntervalMinutes} min` : 'SYNC_ENABLED=false'}</Row>
            <Row label="Last run">{s.lastStart ? <RelativeTime value={s.lastStart} now={now} /> : 'not yet'}</Row>
            <Row label="Duration">{formatDuration(s.lastDurationMs)}</Row>
            <Row label="Next run">{s.nextRun ? <RelativeTime value={s.nextRun} now={now} /> : 'n/a'}</Row>
            <Row label="Last result">
              {s.lastCounts
                ? `${s.lastCounts.ok} ok, ${s.lastCounts.error} failed, ${s.lastCounts.deferred} deferred`
                : 'n/a'}
            </Row>
          </dl>
        </CardBody>
      </Card>
    </div>
  );
}
