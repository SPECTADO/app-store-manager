import { setPublicLinkAction } from '@/app/(app)/products/[productId]/channels/apple/actions';
import { ActionForm } from '@/components/product/action-form';
import { ConfirmAction } from '@/components/product/confirm-action';
import { Badge } from '@/components/ui/badge';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { CopyField } from '@/components/ui/copy-field';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { SubmitButton } from '@/components/ui/submit-button';
import type { AppleBetaGroup } from '@/lib/stores/apple/types';

/** Public TestFlight link of an external group: copy field, Enable / Disable (C1) and the tester limit. */
export function PublicLinkCard({ storeAppId, group }: { storeAppId: string; group: AppleBetaGroup }) {
  const fields = { storeAppId, groupId: group.id };
  const enabled = group.publicLinkEnabled;
  return (
    <Card>
      <CardHeader
        title="Public link"
        actions={<Badge tone={enabled ? 'success' : 'neutral'}>{enabled ? 'Enabled' : 'Disabled'}</Badge>}
      />
      <CardBody className="space-y-3">
        {enabled && group.publicLink ? <CopyField value={group.publicLink} label="Public link" /> : null}
        {enabled ? (
          <ConfirmAction
            action={setPublicLinkAction}
            triggerLabel="Disable link"
            confirmVariant="danger"
            confirmLabel="Disable"
            title={`Disable the public link of ${group.name}`}
            fields={{ ...fields, op: 'disable' }}
          >
            <p>
              Sends: disable the public link of <strong>{group.name}</strong>. The current link stops working.
            </p>
          </ConfirmAction>
        ) : (
          <ConfirmAction
            action={setPublicLinkAction}
            triggerLabel="Enable link"
            confirmLabel="Enable"
            title={`Enable the public link of ${group.name}`}
            fields={{ ...fields, op: 'enable' }}
          >
            <p>
              Sends: enable the public link of <strong>{group.name}</strong>. Anyone with the link can join the group.
            </p>
          </ConfirmAction>
        )}
        {enabled ? (
          <div className="space-y-2">
            <ActionForm action={setPublicLinkAction} className="flex flex-wrap items-end gap-2">
              <input type="hidden" name="storeAppId" value={storeAppId} />
              <input type="hidden" name="groupId" value={group.id} />
              <input type="hidden" name="op" value="limit" />
              <Field
                htmlFor="link-limit"
                label={group.publicLinkLimitEnabled ? 'Tester limit (1 to 10,000)' : 'Tester limit (none set, 1 to 10,000)'}
              >
                <Input
                  id="link-limit"
                  name="limit"
                  type="number"
                  min={1}
                  max={10000}
                  step={1}
                  required
                  defaultValue={group.publicLinkLimitEnabled && group.publicLinkLimit ? group.publicLinkLimit : undefined}
                />
              </Field>
              <SubmitButton pendingLabel="Saving…">Set limit</SubmitButton>
            </ActionForm>
            {group.publicLinkLimitEnabled ? (
              <ConfirmAction
                action={setPublicLinkAction}
                triggerLabel="No limit"
                confirmLabel="Remove limit"
                title={`Remove the tester limit of ${group.name}`}
                fields={{ ...fields, op: 'nolimit' }}
              >
                <p>
                  Sends: remove the tester limit of the public link of <strong>{group.name}</strong>.
                </p>
              </ConfirmAction>
            ) : null}
          </div>
        ) : null}
      </CardBody>
    </Card>
  );
}
