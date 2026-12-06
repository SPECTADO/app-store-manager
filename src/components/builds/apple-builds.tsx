'use client';

import { useActionState, useState } from 'react';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormMessage } from '@/components/ui/form-message';
import { RelativeTime } from '@/components/ui/relative-time';
import { type SelectRow, SelectTable } from '@/components/ui/select-table';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import { type ActionResult, idleResult } from '@/lib/actions/result';
import { type AppleBuildRow, EXPIRE_MAX_BUILDS } from '@/lib/domain/build-usage';
import { EXPIRY_WARNING, buildStateMeta, describeItems, isInUse, isSelectable, usedByText } from './build-view';

export interface AppleBuildsProps {
  storeAppId: string;
  rows: AppleBuildRow[];
  /** admins only: members see the table without checkboxes */
  canExpire: boolean;
  truncated: boolean;
  now: number;
  /** expireBuildsAction (passed in so the component stays testable) */
  action: (prev: ActionResult, form: FormData) => Promise<ActionResult>;
}

function toSelectRow(row: AppleBuildRow, now: number): SelectRow {
  const state = buildStateMeta(row.state);
  const inUse = isInUse(row);
  return {
    id: row.build.id,
    label: row.label,
    disabledReason: row.expire.refusal !== null ? (row.expire.reason ?? 'Cannot be expired') : undefined,
    warn: inUse ? row.expire.confirmReasons.join('; ') : undefined,
    cells: [
      <span key="b">
        <span className="font-mono">{row.build.number}</span>
        {inUse ? (
          <Badge tone="warning" className="ml-1">
            in use
          </Badge>
        ) : null}
      </span>,
      row.build.marketingVersion ?? '-',
      <RelativeTime key="u" value={row.build.uploadedDate} now={now} />,
      <Badge key="s" tone={state.tone} title={row.build.processingState}>
        {state.label}
      </Badge>,
      row.uses.length === 0 ? (
        <span key="x" className="text-gray-400">
          -
        </span>
      ) : (
        <ul key="x" className="space-y-0.5 text-xs">
          {row.uses.map((u, i) => (
            <li key={i}>{usedByText(u)}</li>
          ))}
        </ul>
      ),
    ],
  };
}

const HEAD = ['Build', 'Version', 'Uploaded', 'State', 'Used by'];

/** Apple builds (design v2-rework §4.7): the full inventory, and for an admin the bulk "Expire N builds" (C2). */
export function AppleBuilds({ storeAppId, rows, canExpire, truncated, now, action }: AppleBuildsProps) {
  const [result, dispatch] = useActionState(action, idleResult);
  const [selected, setSelected] = useState<string[]>([]);
  const [acked, setAcked] = useState<string | null>(null);
  const [seen, setSeen] = useState(result);
  if (seen !== result) {
    // The selection lives here (the table is controlled). A successful run drops it: its builds are expired now.
    // A failed run keeps it, so the admin can correct and confirm again.
    setSeen(result);
    if (result.ok) setSelected([]);
    setAcked(null);
  }

  const byId = new Map(rows.map((r) => [r.build.id, r]));
  const chosen = selected.map((id) => byId.get(id)).filter((r): r is AppleBuildRow => !!r && isSelectable(r));
  const inUse = chosen.filter(isInUse);
  const inUseKey = inUse.map((r) => r.build.id).join(',');
  const ackOk = inUse.length === 0 || acked === inUseKey;
  const n = chosen.length;
  const overLimit = n > EXPIRE_MAX_BUILDS;
  const limitText = `At most ${EXPIRE_MAX_BUILDS} builds can be expired in one run`;
  const items = result.ok && result.items ? describeItems(rows, result.items) : [];

  return (
    <div className="space-y-3">
      {truncated ? <Alert tone="warning">The store has more builds than this list reads. Only the newest are shown.</Alert> : null}
      {canExpire ? (
        <div className="flex flex-wrap items-center gap-3">
          <ConfirmDialog
            action={dispatch}
            triggerLabel={n === 0 ? 'Expire builds' : `Expire ${n} ${n === 1 ? 'build' : 'builds'}`}
            triggerVariant="danger"
            triggerDisabled={n === 0 || overLimit}
            triggerTitle={n === 0 ? 'Select builds to expire' : overLimit ? limitText : undefined}
            title={`Expire ${n} ${n === 1 ? 'build' : 'builds'}`}
            confirmLabel={`Expire ${n} ${n === 1 ? 'build' : 'builds'}`}
            confirmVariant="danger"
            mode="c2"
            token={`expire ${n}`}
            blocked={n === 0 || overLimit || !ackOk}
            fields={{ storeAppId }}
          >
            {chosen.map((r) => (
              <input key={r.build.id} type="hidden" name="buildIds" value={r.build.id} />
            ))}
            {ackOk
              ? inUse.map((r) => <input key={r.build.id} type="hidden" name="confirmInUseIds" value={r.build.id} />)
              : null}
            <ul className="list-disc pl-5">
              {chosen.map((r) => (
                <li key={r.build.id}>
                  {r.label}
                  {isInUse(r) ? <span className="text-amber-700"> ({r.expire.confirmReasons.join('; ')})</span> : null}
                </li>
              ))}
            </ul>
            <p className="font-medium">{EXPIRY_WARNING}</p>
            {inUse.length > 0 ? (
              <Checkbox
                label={`Expire the ${inUse.length} ${inUse.length === 1 ? 'build' : 'builds'} that ${inUse.length === 1 ? 'is' : 'are'} still in use`}
                checked={acked === inUseKey}
                onChange={(e) => setAcked(e.target.checked ? inUseKey : null)}
              />
            ) : null}
          </ConfirmDialog>
          <p className={overLimit ? 'text-xs text-red-700' : 'text-xs text-gray-500'} role={overLimit ? 'alert' : undefined}>
            {overLimit
              ? `${limitText}: ${n} are selected. Untick ${n - EXPIRE_MAX_BUILDS}.`
              : `Only administrators can expire builds. ${limitText}; "Select all" stops there.`}
          </p>
        </div>
      ) : null}
      <SelectTable
        name="select"
        head={HEAD}
        rows={rows.map((r) => toSelectRow(r, now))}
        selectable={canExpire}
        selected={selected}
        maxSelected={EXPIRE_MAX_BUILDS}
        onSelectionChange={setSelected}
      />
      <FormMessage result={result.ok ? { ok: true, message: result.items ? result.message : '' } : result} />
      {items.length > 0 ? (
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">Result</h3>
          <Table>
            <THead>
              <Tr>
                <Th>Build</Th>
                <Th>Status</Th>
                <Th>Message</Th>
              </Tr>
            </THead>
            <TBody>
              {items.map((i) => (
                <Tr key={i.label}>
                  <Td>{i.label}</Td>
                  <Td>
                    <Badge tone={i.status === 'ok' ? 'success' : i.status === 'skipped' ? 'neutral' : 'danger'}>{i.status}</Badge>
                  </Td>
                  <Td>{i.message ?? ''}</Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        </div>
      ) : null}
    </div>
  );
}
