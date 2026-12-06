import {
  declareEncryptionAction,
  removeBuildFromGroupAction,
  submitBetaReviewAction,
} from '@/app/(app)/products/[productId]/channels/apple/actions';
import { ConfirmAction } from '@/components/product/confirm-action';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { ChannelStateBadge } from '@/components/ui/channel-state-badge';
import { EmptyState } from '@/components/ui/empty-state';
import { RelativeTime } from '@/components/ui/relative-time';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import { allowedBuildActions } from '@/lib/domain/release-stage';
import type { ChannelSlot } from '@/lib/domain/types';
import type { AppleBetaGroup, AppleBuild } from '@/lib/stores/apple/types';

export interface GroupBuild {
  build: AppleBuild;
  slot: ChannelSlot;
  /** shown as "Expired" instead of the slot state */
  expired?: boolean;
}

/** The builds of one group with their state in it; Remove, and the review / export compliance steps they offer. */
export function GroupBuilds({
  storeAppId,
  group,
  builds,
  now,
}: {
  storeAppId: string;
  group: AppleBetaGroup;
  builds: GroupBuild[];
  now: number;
}) {
  if (builds.length === 0) return <EmptyState title="No builds in this group yet" />;
  return (
    <Card>
      <Table>
        <THead>
          <Tr>
            <Th>Build</Th>
            <Th>Version</Th>
            <Th>Uploaded</Th>
            <Th>State</Th>
            <Th>Actions</Th>
          </Tr>
        </THead>
        <TBody>
          {builds.map(({ build: b, slot, expired }) => {
            const allowed = allowedBuildActions(b, group, { groups: [group] });
            const label = `${b.marketingVersion ?? '?'} (${b.number})`;
            return (
              <Tr key={b.id}>
                <Td className="font-mono">{b.number}</Td>
                <Td>{b.marketingVersion ?? '-'}</Td>
                <Td>
                  <RelativeTime value={b.uploadedDate} now={now} />
                </Td>
                <Td>
                  {expired ? (
                    <Badge tone="neutral" title={slot.rawState}>
                      Expired
                    </Badge>
                  ) : (
                    <>
                      <ChannelStateBadge state={slot.state} title={slot.rawState} />
                      {slot.hint ? <div className="text-xs text-gray-500">{slot.hint}</div> : null}
                    </>
                  )}
                </Td>
                <Td>
                  <div className="flex flex-wrap items-start gap-2">
                    {allowed.includes('removeBuildFromGroup') ? (
                      <ConfirmAction
                        action={removeBuildFromGroupAction}
                        triggerLabel="Remove"
                        title={`Remove build ${label} from ${group.name}`}
                        confirmLabel="Remove"
                        confirmVariant="danger"
                        fields={{ storeAppId, buildId: b.id, groupId: group.id }}
                      >
                        <p>
                          Sends: remove build <strong>{label}</strong> from the group <strong>{group.name}</strong>.
                        </p>
                      </ConfirmAction>
                    ) : null}
                    {allowed.includes('submitBetaReview') ? (
                      <ConfirmAction
                        action={submitBetaReviewAction}
                        triggerLabel="Submit for beta review"
                        title={`Submit build ${label} for Beta App Review`}
                        confirmLabel="Submit"
                        fields={{ storeAppId, buildId: b.id, groupId: group.id }}
                      >
                        <p>
                          Sends: submit build <strong>{label}</strong> to Apple for Beta App Review. The precheck runs again when
                          you confirm.
                        </p>
                      </ConfirmAction>
                    ) : null}
                    {allowed.includes('declareEncryption')
                      ? ([true, false] as const).map((uses) => (
                          <ConfirmAction
                            key={String(uses)}
                            action={declareEncryptionAction}
                            triggerLabel={uses ? 'Declare: uses encryption' : 'Declare: no non-exempt encryption'}
                            title={`Export compliance for build ${label}`}
                            confirmLabel="Declare"
                            confirmVariant="danger"
                            mode="c2"
                            token={b.number}
                            fields={{ storeAppId, buildId: b.id, groupId: group.id, uses: String(uses) }}
                          >
                            <p>
                              Legal declaration: this build <strong>{uses ? 'uses' : 'does not use'}</strong> non-exempt
                              encryption.
                            </p>
                          </ConfirmAction>
                        ))
                      : null}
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
