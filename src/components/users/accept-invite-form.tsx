'use client';

import { useActionState } from 'react';
import { acceptInviteAction } from '@/app/(public)/invite/[token]/actions';
import { Field } from '@/components/ui/field';
import { FormMessage } from '@/components/ui/form-message';
import { Input } from '@/components/ui/input';
import { SubmitButton } from '@/components/ui/submit-button';
import { idleResult } from '@/lib/actions/result';

export function AcceptInviteForm({ token }: { token: string }) {
  const [result, formAction] = useActionState(acceptInviteAction, idleResult);
  const errors = result.ok ? {} : (result.error.fieldErrors ?? {});
  return (
    <form action={formAction} className="space-y-4">
      <input type="hidden" name="token" value={token} />
      <FormMessage result={result} />
      <Field htmlFor="password" label="Password" hint="12 to 256 characters" error={errors.password}>
        <Input id="password" name="password" type="password" autoComplete="new-password" required minLength={12} maxLength={256} />
      </Field>
      <Field htmlFor="confirm" label="Confirm password" error={errors.confirm}>
        <Input id="confirm" name="confirm" type="password" autoComplete="new-password" required minLength={12} maxLength={256} />
      </Field>
      <SubmitButton pendingLabel="Saving…" className="w-full">
        Set password and sign in
      </SubmitButton>
    </form>
  );
}
