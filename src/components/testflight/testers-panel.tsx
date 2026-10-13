import { addTesterAction, removeTesterAction } from '@/app/(app)/products/[productId]/apple/actions';
import { ActionForm } from '@/components/product/action-form';
import { ConfirmAction } from '@/components/product/confirm-action';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { SubmitButton } from '@/components/ui/submit-button';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import type { AppleBetaGroup, AppleTester } from '@/lib/stores/apple/types';

/** Group detail: testers (read on demand), add-tester form, remove (C1: this group only). */
export function TestersPanel({ storeAppId, group, testers }: { storeAppId: string; group: AppleBetaGroup; testers: AppleTester[] }) {
  return (
    <Card>
      <CardHeader title={`Testers in ${group.name}`} />
      <CardBody className="space-y-4">
        {testers.length === 0 ? (
          <p className="text-sm text-gray-500">No testers in this group.</p>
        ) : (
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
                  <Td>{t.email ?? '-'}</Td>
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
                        Removes <strong>{t.email ?? t.id}</strong> from the group <strong>{group.name}</strong> only. The tester stays in
                        TestFlight and in other groups.
                      </p>
                    </ConfirmAction>
                  </Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        )}
        <ActionForm action={addTesterAction} className="space-y-2">
          <input type="hidden" name="storeAppId" value={storeAppId} />
          <input type="hidden" name="groupId" value={group.id} />
          <div className="grid gap-2 sm:grid-cols-3">
            <Field htmlFor="tester-email" label="Email">
              <Input id="tester-email" name="email" type="email" required maxLength={320} />
            </Field>
            <Field htmlFor="tester-first" label="First name (optional)">
              <Input id="tester-first" name="firstName" maxLength={100} />
            </Field>
            <Field htmlFor="tester-last" label="Last name (optional)">
              <Input id="tester-last" name="lastName" maxLength={100} />
            </Field>
          </div>
          {group.isInternal ? (
            <p className="text-xs text-gray-500">Internal groups accept only App Store Connect users.</p>
          ) : null}
          <SubmitButton pendingLabel="Adding…">Add tester</SubmitButton>
        </ActionForm>
      </CardBody>
    </Card>
  );
}
