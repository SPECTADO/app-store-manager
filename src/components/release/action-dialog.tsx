'use client';

import { useActionState } from 'react';
import { ConfirmDialog, type ConfirmDialogProps } from '@/components/ui/confirm-dialog';
import { FormMessage } from '@/components/ui/form-message';
import type { ActionResult } from '@/lib/actions/result';

/** A server action with the screens.md §2 signature. */
export type ReleaseAction = (prev: ActionResult, form: FormData) => Promise<ActionResult>;

const IDLE: ActionResult = { ok: true, message: '' };

export interface ActionDialogProps extends Omit<ConfirmDialogProps, 'action'> {
  action: ReleaseAction;
}

/**
 * One wizard button: a C1/C2 ConfirmDialog bound to its own useActionState, with the result shown under it. The
 * dialog body (children) lives inside the dialog's form, so inputs placed there (e.g. a percentage) are posted too.
 */
export function ActionDialog({ action, ...dialog }: ActionDialogProps) {
  const [result, dispatch] = useActionState(action, IDLE);
  return (
    <div className="space-y-2">
      <ConfirmDialog action={dispatch} {...dialog} />
      <FormMessage result={result} />
    </div>
  );
}
