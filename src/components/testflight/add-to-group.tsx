'use client';

import { useState } from 'react';
import { addBuildToGroupAction } from '@/app/(app)/products/[productId]/apple/actions';
import { ConfirmAction } from '@/components/product/confirm-action';
import { Select } from '@/components/ui/select';

export interface GroupOption {
  id: string;
  name: string;
  isInternal: boolean;
}

/** "Add to group" select (only the groups `allowedBuildActions` offers) plus the C1 confirmation. */
export function AddToGroup({ storeAppId, buildId, label, groups }: { storeAppId: string; buildId: string; label: string; groups: GroupOption[] }) {
  const [groupId, setGroupId] = useState('');
  const group = groups.find((g) => g.id === groupId);
  return (
    <div className="flex flex-wrap items-start gap-1">
      <Select
        aria-label={`Add build ${label} to group`}
        value={groupId}
        onChange={(e) => setGroupId(e.target.value)}
        className="w-auto py-1 text-xs"
      >
        <option value="">Add to group…</option>
        {groups.map((g) => (
          <option key={g.id} value={g.id}>
            {g.name} ({g.isInternal ? 'internal' : 'external'})
          </option>
        ))}
      </Select>
      <ConfirmAction
        action={addBuildToGroupAction}
        triggerLabel="Add"
        triggerDisabled={!group}
        title={`Add build ${label} to ${group?.name ?? 'group'}`}
        confirmLabel="Add to group"
        fields={{ storeAppId, buildId, groupId }}
      >
        <p>
          Sends: add build <strong>{label}</strong> to the {group?.isInternal ? 'internal' : 'external'} group{' '}
          <strong>{group?.name}</strong>.
        </p>
        {group && !group.isInternal ? <p>Adding a build to an external group may trigger Beta App Review.</p> : null}
      </ConfirmAction>
    </div>
  );
}
