import { removeTesterAction } from '@/app/(app)/products/[productId]/channels/apple/actions';
import { ConfirmAction } from '@/components/product/confirm-action';
import { Alert } from '@/components/ui/alert';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import type { AppleBetaGroup, AppleTester } from '@/lib/stores/apple/types';
import { AddTestersForm } from './add-testers-form';

/** Group testers (read on demand), the multi-email add form and Remove (C1: this group only). */
export function TestersPanel({
  storeAppId,
  group,
  testers,
  error,
}: {
  storeAppId: string;
  group: AppleBetaGroup;
  testers: AppleTester[] | null;
  error: string | null;
}) {
  return (
    <Card>
      <CardHeader title={`Testers in ${group.name}`} />
      <CardBody className="space-y-4">
        {error ? <Alert tone="danger">{error}</Alert> : null}
        {testers && testers.length === 0 ? <p className="text-sm text-gray-500">No testers in this group.</p> : null}
        {testers && testers.length > 0 ? (
          <Table>
            <THead>
              <Tr>
                <Th>Email</Th>
                <Th>Name</Th>
                <Th>State</Th>
                <Th>Actions</Th>
              </Tr>
            </THead>
            <TBody>
              {testers.map((t) => (
                <Tr key={t.id}>
                  <Td>{t.email ?? <span className="text-gray-500">Joined by public link</span>}</Td>
                  <Td>{[t.firstName, t.lastName].filter(Boolean).join(' ') || '-'}</Td>
                  <Td>{t.state ?? t.inviteType ?? '-'}</Td>
                  <Td>
                    <ConfirmAction
                      action={removeTesterAction}
                      triggerLabel="Remove"
                      title={`Remove ${t.email ?? 'tester'}`}
                      confirmLabel="Remove"
                      confirmVariant="danger"
                      fields={{ storeAppId, groupId: group.id, testerId: t.id, email: t.email ?? '' }}
                    >
                      <p>
                        Removes <strong>{t.email ?? 'this tester'}</strong> from the group <strong>{group.name}</strong> only. The
                        tester stays in TestFlight and in other groups.
                      </p>
                    </ConfirmAction>
                  </Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        ) : null}
        <AddTestersForm storeAppId={storeAppId} groupId={group.id} isInternal={group.isInternal} />
      </CardBody>
    </Card>
  );
}
