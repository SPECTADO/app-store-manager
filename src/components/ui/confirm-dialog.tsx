'use client';

import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import type { ActionResult } from '@/lib/actions/result';
import { Button, type ButtonVariant } from './button';
import { Dialog } from './dialog';
import { FormMessage } from './form-message';
import { Input } from './input';
import { keepFormOnSubmit } from './keep-form';
import { SubmitButton } from './submit-button';

export interface ConfirmDialogProps {
  /** Form action: a server action, or the dispatcher from useActionState. */
  action: (formData: FormData) => void | Promise<void>;
  triggerLabel: ReactNode;
  triggerVariant?: ButtonVariant;
  triggerDisabled?: boolean;
  /** tooltip, e.g. why the trigger is disabled */
  triggerTitle?: string;
  title: string;
  /** "Exactly what will be sent" (screens.md §2) */
  children: ReactNode;
  confirmLabel?: string;
  confirmVariant?: ButtonVariant;
  /** Extra hidden inputs posted with the form (ids, values). */
  fields?: Record<string, string>;
  /** C1 (default): plain confirmation. C2: the user must type `token`; it is posted as `confirm`. */
  mode?: 'c1' | 'c2';
  /** C2 only: the string to type (version, package name, label). */
  token?: string;
  /** Blocks the confirm button, e.g. while precheck blockers exist. */
  blocked?: boolean;
  /**
   * Form mode, for a dialog that carries real inputs: pass the action's result (useActionState). The dialog then
   * stays open until the result is ok, keeps everything that was typed when the action fails, and shows the error
   * inside. Without it the dialog closes on submit and the caller shows the result next to the trigger.
   */
  result?: ActionResult;
  /** Form mode: the pending flag of useActionState (the form status is not set there). */
  pending?: boolean;
}

/**
 * C1/C2 confirmation (screens.md §2). The token is only a client-side convenience: the server action must still
 * check `confirm` against the value it computes itself (z.literal(expected)).
 */
export function ConfirmDialog({
  action,
  triggerLabel,
  triggerVariant,
  triggerDisabled,
  triggerTitle,
  title,
  children,
  confirmLabel = 'Confirm',
  confirmVariant = 'primary',
  fields,
  mode = 'c1',
  token,
  blocked,
  result,
  pending,
}: ConfirmDialogProps) {
  const [typed, setTyped] = useState('');
  const confirmId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const formMode = result !== undefined;
  // Form mode: each ok result bumps `done`, which closes the dialog and remounts the inputs with their defaults.
  const [seen, setSeen] = useState(result);
  const [done, setDone] = useState(0);
  if (seen !== result) {
    setSeen(result);
    if (result?.ok) setDone(done + 1);
  }
  useEffect(() => {
    if (done > 0) formRef.current?.closest('dialog')?.close();
  }, [done]);
  const needsToken = mode === 'c2';
  const tokenOk = !needsToken || (token !== undefined && token.length > 0 && typed === token);
  return (
    <Dialog
      triggerLabel={triggerLabel}
      triggerVariant={triggerVariant}
      triggerDisabled={triggerDisabled}
      triggerTitle={triggerTitle}
      title={title}
      onClose={() => setTyped('')}
    >
      <form
        ref={formRef}
        action={action}
        className="space-y-4"
        onSubmit={
          formMode
            ? keepFormOnSubmit(action)
            : (e) => {
                // FormData is read after this handler; closing only hides the dialog, the inputs stay in the DOM.
                e.currentTarget.closest('dialog')?.close();
              }
        }
      >
        {Object.entries(fields ?? {}).map(([name, value]) => (
          <input key={name} type="hidden" name={name} value={value} />
        ))}
        <div key={done} className="space-y-2 text-sm text-gray-800">
          {children}
        </div>
        {needsToken ? (
          <div className="space-y-1">
            <label htmlFor={confirmId} className="block text-sm font-medium">
              Type <code className="rounded bg-gray-100 px-1 py-0.5 font-mono text-xs">{token}</code> to confirm
            </label>
            <Input
              id={confirmId}
              name="confirm"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
            />
          </div>
        ) : null}
        {result && !result.ok ? <FormMessage result={result} /> : null}
        <div className="flex justify-end gap-2">
          <Button
            variant="secondary"
            onClick={(e) => e.currentTarget.closest('dialog')?.close()}
          >
            Cancel
          </Button>
          <SubmitButton variant={confirmVariant} disabled={blocked || !tokenOk} pending={pending}>
            {confirmLabel}
          </SubmitButton>
        </div>
      </form>
    </Dialog>
  );
}
