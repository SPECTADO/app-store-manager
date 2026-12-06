'use client';

import { useState } from 'react';
import { sendBuildToGroupAction } from '@/app/(app)/products/[productId]/channels/apple/actions';
import { ConfirmAction } from '@/components/product/confirm-action';
import { Select } from '@/components/ui/select';

export interface SendOption {
  buildId: string;
  /** "3.4.0 (420)" */
  label: string;
  /** null = can be sent; otherwise why not (the option is disabled) */
  refusal: string | null;
  /** the planned beta review: shown in the dialog */
  needsReview: boolean;
  /** blockers of the adapter precheck; they disable the confirm button */
  blockers: string[];
  warnings: string[];
  /** the build is already in the group: only the review is sent */
  inGroup: boolean;
}

/** "Send a build" picker (the newest 200 builds; ineligible ones disabled with their reason) plus the C1 dialog. */
export function SendBuild({
  storeAppId,
  groupId,
  groupName,
  isInternal,
  options,
}: {
  storeAppId: string;
  groupId: string;
  groupName: string;
  isInternal: boolean;
  options: SendOption[];
}) {
  const [buildId, setBuildId] = useState('');
  const chosen = options.find((o) => o.buildId === buildId);
  return (
    <div className="flex flex-wrap items-start gap-2">
      <Select
        aria-label={`Send a build to ${groupName}`}
        value={buildId}
        onChange={(e) => setBuildId(e.target.value)}
        className="w-auto"
      >
        <option value="">Send a build…</option>
        {options.map((o) => (
          <option key={o.buildId} value={o.buildId} disabled={o.refusal !== null}>
            {o.label}
            {o.refusal ? ` - ${o.refusal}` : o.inGroup ? ' - in the group, needs review' : ''}
          </option>
        ))}
      </Select>
      <ConfirmAction
        action={sendBuildToGroupAction}
        triggerLabel="Send"
        triggerDisabled={!chosen || chosen.refusal !== null}
        title={`Send build ${chosen?.label ?? ''} to ${groupName}`}
        confirmLabel={chosen?.needsReview ? 'Send and submit for review' : 'Send'}
        fields={{ storeAppId, groupId, buildId }}
        blocked={(chosen?.blockers.length ?? 0) > 0}
      >
        <p>
          Sends: {chosen?.inGroup ? 'nothing to add, the build is in' : 'add build'} <strong>{chosen?.label}</strong>{' '}
          {chosen?.inGroup ? '' : 'to '}the {isInternal ? 'internal' : 'external'} group <strong>{groupName}</strong>.
        </p>
        {chosen?.needsReview ? <p>The build will be submitted for Beta App Review.</p> : null}
        {chosen && chosen.blockers.length > 0 ? (
          <div>
            <p className="font-medium text-red-700">Beta review is blocked until fixed in App Store Connect:</p>
            <ul className="list-disc pl-5">
              {chosen.blockers.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {chosen && chosen.warnings.length > 0 ? (
          <div>
            <p className="font-medium text-amber-800">Warnings:</p>
            <ul className="list-disc pl-5">
              {chosen.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </ConfirmAction>
    </div>
  );
}
