'use client';

import { setPlayJoinLinkAction } from '@/app/(app)/products/[productId]/channels/google/actions';
import { ActionForm } from '@/components/product/action-form';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { CopyField } from '@/components/ui/copy-field';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { SubmitButton } from '@/components/ui/submit-button';

/** The stored join link of a track: a CopyField for everyone, the edit form for admins only. */
export function JoinLinkCard({ storeAppId, track, link, isAdmin }: { storeAppId: string; track: string; link: string | null; isAdmin: boolean }) {
  return (
    <Card>
      <CardHeader title="Join link" />
      <CardBody className="space-y-3 text-sm">
        {link ? (
          <CopyField value={link} label="join link" />
        ) : (
          <p className="text-gray-500">
            No link stored. The Play API does not return the opt-in link of a track; {isAdmin ? 'paste it below' : 'an administrator can store it here'}.
          </p>
        )}
        {isAdmin ? (
          <ActionForm action={setPlayJoinLinkAction} className="space-y-2">
            <input type="hidden" name="storeAppId" value={storeAppId} />
            <input type="hidden" name="track" value={track} />
            <Field htmlFor="join-link" label="Join link" hint="An https://play.google.com/ address. Leave empty to remove the stored link.">
              <Input id="join-link" name="url" type="url" maxLength={500} defaultValue={link ?? ''} placeholder="https://play.google.com/apps/testing/…" />
            </Field>
            <SubmitButton pendingLabel="Saving…">Save link</SubmitButton>
          </ActionForm>
        ) : null}
      </CardBody>
    </Card>
  );
}
