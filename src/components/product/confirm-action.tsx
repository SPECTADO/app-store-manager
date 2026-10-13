'use client';

import { type ReactNode, useActionState } from 'react';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormMessage } from '@/components/ui/form-message';
import type { ButtonVariant } from '@/components/ui/button';
import { type ActionResult, idleResult } from '@/lib/actions/result';

export interface ConfirmActionProps {
  /** a server action with the (prev, form) signature */
  action: (prev: ActionResult, form: FormData) => Promise<ActionResult>;
  triggerLabel: ReactNode;
  triggerVariant?: ButtonVariant;
  triggerDisabled?: boolean;
  triggerTitle?: string;
  title: string;
  children: ReactNode;
  confirmLabel?: string;
  confirmVariant?: ButtonVariant;
  fields?: Record<string, string>;
  mode?: 'c1' | 'c2';
  token?: string;
  blocked?: boolean;
}

/** ConfirmDialog bound to a server action; the result (the dialog closes on submit) shows next to the trigger. */
export function ConfirmAction({ action, ...dialog }: ConfirmActionProps) {
  const [result, dispatch] = useActionState(action, idleResult);
  return (
    <div className="space-y-1">
      <ConfirmDialog {...dialog} action={dispatch} />
      <FormMessage result={result} />
    </div>
  );
}
