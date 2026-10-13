import { removeBuildFromGroupAction } from '@/app/(app)/products/[productId]/apple/actions';
import { ConfirmAction } from '@/components/product/confirm-action';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { RelativeTime } from '@/components/ui/relative-time';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import type { AppleBetaGroup, AppleBuild } from '@/lib/stores/apple/types';
import { type BetaReviewInfo, buildRowActions } from '@/lib/services/testflight';
import { AddToGroup } from './add-to-group';
import { BuildMenu } from './build-menu';

export interface BuildsTableProps {
  storeAppId: string;
  builds: AppleBuild[];
  groups: AppleBetaGroup[];
  /** per build id; absent = not checked */
  prechecks: Record<string, { info: BetaReviewInfo | null; failed: boolean }>;
  now: number;
}

/** TestFlight builds (screens.md §3): states, group chips (× removes), "Add to group" and the row menu. */
export function BuildsTable({ storeAppId, builds, groups, prechecks, now }: BuildsTableProps) {
  return (
    <Card>
      <Table>
        <THead>
          <Tr>
            <Th>Build</Th>
            <Th>Version</Th>
            <Th>Uploaded</Th>
            <Th>Internal</Th>
            <Th>External</Th>
            <Th>Groups</Th>
            <Th>Actions</Th>
          </Tr>
        </THead>
        <TBody>
          {builds.map((b) => {
            const actions = buildRowActions(b, groups, prechecks[b.id]?.info?.blockers);
            const label = `${b.marketingVersion ?? '?'} (${b.number})`;
            return (
              <Tr key={b.id} id={`build-${b.id}`}>
                <Td className="font-mono">
                  {b.number}
                  {b.expired ? <Badge tone="danger" className="ml-1">expired</Badge> : null}
                </Td>
                <Td>{b.marketingVersion ?? '-'}</Td>
                <Td>
                  <RelativeTime value={b.uploadedDate} now={now} />
                  {b.expirationDate && !b.expired ? (
                    <div className="text-xs text-gray-500">
                      expires <RelativeTime value={b.expirationDate} now={now} />
                    </div>
                  ) : null}
                </Td>
                <Td>
                  <Badge title={b.processingState}>{b.internalState ?? b.processingState}</Badge>
                </Td>
                <Td>
                  {b.externalState ? <Badge title={b.betaReview?.state}>{b.externalState}</Badge> : <span className="text-gray-400">-</span>}
                  {b.betaReview ? <div className="text-xs text-gray-500">review: {b.betaReview.state}</div> : null}
                </Td>
                <Td>
                  <ul className="flex flex-wrap gap-1">
                    {b.groupIds.map((gid) => {
                      const g = groups.find((x) => x.id === gid);
                      if (!g) return null;
                      const removable = actions.removeFrom.some((x) => x.id === gid);
                      return (
                        <li key={gid} className="flex items-center gap-1 rounded-full bg-gray-100 pl-2 text-xs">
                          <span>{g.name}</span>
                          {removable ? (
                            <ConfirmAction
                              action={removeBuildFromGroupAction}
                              triggerLabel={<span aria-hidden>×</span>}
                              triggerTitle={`Remove from ${g.name}`}
                              title={`Remove build ${label} from ${g.name}`}
                              confirmLabel="Remove"
                              confirmVariant="danger"
                              fields={{ storeAppId, buildId: b.id, groupId: gid }}
                            >
                              <p>
                                Sends: remove build <strong>{label}</strong> from the group <strong>{g.name}</strong>.
                              </p>
                            </ConfirmAction>
                          ) : (
                            <span className="pr-2" />
                          )}
                        </li>
                      );
                    })}
                    {b.groupIds.length === 0 ? <li className="text-xs text-gray-400">none</li> : null}
                  </ul>
                </Td>
                <Td>
                  <div className="space-y-1">
                    {actions.addTo.length > 0 ? (
                      <AddToGroup
                        storeAppId={storeAppId}
                        buildId={b.id}
                        label={label}
                        groups={actions.addTo.map((g) => ({ id: g.id, name: g.name, isInternal: g.isInternal }))}
                      />
                    ) : null}
                    <BuildMenu
                      storeAppId={storeAppId}
                      buildId={b.id}
                      number={b.number}
                      label={label}
                      actions={actions}
                      precheck={prechecks[b.id]?.info ?? null}
                      precheckFailed={prechecks[b.id]?.failed ?? false}
                    />
                  </div>
                </Td>
              </Tr>
            );
          })}
        </TBody>
      </Table>
    </Card>
  );
}
