'use client';

import { type ReactNode, useActionState } from 'react';
import { FormMessage } from '@/components/ui/form-message';
import { type ActionResult, idleResult } from '@/lib/actions/result';

/** A plain (no confirmation) form bound to a server action, with its result message underneath. */
export function ActionForm({
  action,
  children,
  className,
}: {
  action: (prev: ActionResult, form: FormData) => Promise<ActionResult>;
  children: ReactNode;
  className?: string;
}) {
  const [result, dispatch] = useActionState(action, idleResult);
  return (
    <form action={dispatch} className={className}>
      {children}
      <FormMessage result={result} />
    </form>
  );
}
