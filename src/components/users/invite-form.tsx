'use client';

import { useActionState } from 'react';
import { inviteUserAction } from '@/app/(app)/admin/users/actions';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Field } from '@/components/ui/field';
import { FormMessage } from '@/components/ui/form-message';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { SubmitButton } from '@/components/ui/submit-button';
import type { UserActionResult } from '@/lib/services/users';
import { InviteLink } from './invite-link';

const initial: UserActionResult = { ok: true, message: '' };

export function InviteForm() {
  const [result, formAction] = useActionState(inviteUserAction, initial);
  const errors = result.ok ? {} : (result.error.fieldErrors ?? {});
  return (
    <Card>
      <CardHeader title="Invite a user" />
      <CardBody className="space-y-3">
        <form action={formAction} className="grid gap-3 sm:grid-cols-4 sm:items-end">
          <Field htmlFor="invite-email" label="Email" error={errors.email}>
            <Input id="invite-email" name="email" type="email" required />
          </Field>
          <Field htmlFor="invite-name" label="Name" error={errors.name}>
            <Input id="invite-name" name="name" />
          </Field>
          <Field htmlFor="invite-role" label="Role" error={errors.role}>
            <Select id="invite-role" name="role" defaultValue="member">
              <option value="member">member</option>
              <option value="admin">admin</option>
            </Select>
          </Field>
          <SubmitButton pendingLabel="Inviting…">Create invite</SubmitButton>
        </form>
        <FormMessage result={result} />
        {result.inviteUrl ? <InviteLink url={result.inviteUrl} expiresAt={result.expiresAt} /> : null}
      </CardBody>
    </Card>
  );
}
