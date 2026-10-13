'use client';

import { useActionState } from 'react';
import { loginAction } from '@/app/(public)/login/actions';
import { FormMessage } from '@/components/ui/form-message';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { SubmitButton } from '@/components/ui/submit-button';
import { idleResult } from '@/lib/actions/result';

export function LoginForm({ next }: { next: string }) {
  const [result, formAction] = useActionState(loginAction, idleResult);
  return (
    <form action={formAction} className="space-y-4">
      <input type="hidden" name="next" value={next} />
      <FormMessage result={result} />
      <Field htmlFor="email" label="Email">
        <Input id="email" name="email" type="email" autoComplete="username" required autoFocus />
      </Field>
      <Field htmlFor="password" label="Password">
        <Input id="password" name="password" type="password" autoComplete="current-password" required />
      </Field>
      <SubmitButton pendingLabel="Signing in…" className="w-full">
        Sign in
      </SubmitButton>
    </form>
  );
}
