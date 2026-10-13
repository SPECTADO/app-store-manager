import type { AuditRow } from '@/db/schema';
import { Table, TBody, Td, Th, THead, Tr } from '@/components/ui/table';
import { auditDisplayState } from '@/lib/services/audit-queries';
import { OutcomeChip } from './outcome-chip';

/** The scheduler's audit identity (audit.ts SYSTEM_ACTOR): shown as "System". */
const SYSTEM_EMAIL = 'system (scheduler)';

function stamp(d: Date): string {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function duration(ms: number | null): string {
  if (ms === null) return '-';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function Json({ value }: { value: unknown }) {
  return (
    <pre className="max-h-64 overflow-auto rounded bg-gray-50 p-2 text-xs whitespace-pre-wrap break-all">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function Details({ row }: { row: AuditRow }) {
  const hasParams = Object.keys(row.params).length > 0;
  const hasProgress = row.progress !== null && Object.keys(row.progress).length > 0;
  return (
    <details>
      <summary className="cursor-pointer text-xs text-blue-700">Details</summary>
      <div className="mt-2 space-y-2 text-xs">
        {hasParams ? (
          <div>
            <p className="font-medium text-gray-700">Params</p>
            <Json value={row.params} />
          </div>
        ) : null}
        {row.errorKind || row.errorCode || row.errorMessage ? (
          <div>
            <p className="font-medium text-gray-700">Error</p>
            <p>
              {row.errorKind ? <span className="font-mono">{row.errorKind}</span> : null}
              {row.errorCode ? <span className="ml-2 font-mono">{row.errorCode}</span> : null}
            </p>
            {row.errorMessage ? <p className="mt-1 whitespace-pre-wrap break-words">{row.errorMessage}</p> : null}
          </div>
        ) : null}
        {hasProgress ? (
          <div>
            <p className="font-medium text-gray-700">Progress</p>
            <Json value={row.progress} />
          </div>
        ) : null}
        {!hasParams && !row.errorMessage && !hasProgress ? <p className="text-gray-500">No further details.</p> : null}
        <p className="text-gray-500">Entry #{row.id}</p>
      </div>
    </details>
  );
}

export function AuditTable({ rows, now }: { rows: AuditRow[]; now: number }) {
  return (
    <Table>
      <THead>
        <Tr>
          <Th>Time (UTC)</Th>
          <Th>User</Th>
          <Th>Action</Th>
          <Th>Target</Th>
          <Th>Outcome</Th>
          <Th>Duration</Th>
          <Th>
            <span className="sr-only">Details</span>
          </Th>
        </Tr>
      </THead>
      <TBody>
        {rows.map((row) => (
          <Tr key={row.id}>
            <Td className="whitespace-nowrap">{stamp(row.at)}</Td>
            <Td>{row.userId === null && row.userEmail === SYSTEM_EMAIL ? 'System' : row.userEmail}</Td>
            <Td className="font-mono text-xs">{row.action}</Td>
            <Td className="max-w-xs break-words">{row.target}</Td>
            <Td>
              <OutcomeChip state={auditDisplayState(row, now)} />
            </Td>
            <Td className="whitespace-nowrap">{duration(row.durationMs)}</Td>
            <Td className="min-w-40">
              <Details row={row} />
            </Td>
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}
