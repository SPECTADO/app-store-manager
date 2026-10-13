'use client';

import { X } from 'lucide-react';
import { type ReactNode, useId, useRef } from 'react';
import { Button, type ButtonVariant } from './button';

export interface DialogProps {
  triggerLabel: ReactNode;
  triggerVariant?: ButtonVariant;
  triggerDisabled?: boolean;
  triggerTitle?: string;
  title: string;
  description?: ReactNode;
  /** called after the dialog closes (Esc, backdrop, close button, or programmatic) */
  onClose?: () => void;
  children: ReactNode;
}

/**
 * Native modal <dialog>: showModal() gives the focus trap, Esc handling, inert background and focus return to the
 * trigger for free. A click on the backdrop (the dialog element itself) closes it.
 */
export function Dialog({
  triggerLabel,
  triggerVariant = 'secondary',
  triggerDisabled,
  triggerTitle,
  title,
  description,
  onClose,
  children,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  return (
    <>
      <Button
        size="sm"
        variant={triggerVariant}
        disabled={triggerDisabled}
        title={triggerTitle}
        onClick={() => ref.current?.showModal()}
      >
        {triggerLabel}
      </Button>
      <dialog
        ref={ref}
        aria-labelledby={titleId}
        onClose={onClose}
        onClick={(e) => {
          if (e.target === e.currentTarget) e.currentTarget.close();
        }}
        className="m-auto w-[min(32rem,calc(100vw-2rem))] rounded-lg border border-gray-200 bg-white p-0 text-gray-900 shadow-xl backdrop:bg-black/40"
      >
        <div className="space-y-4 p-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 id={titleId} className="text-base font-semibold">
                {title}
              </h2>
              {description ? <p className="mt-1 text-sm text-gray-600">{description}</p> : null}
            </div>
            <button
              type="button"
              aria-label="Close"
              className="rounded p-1 text-gray-500 hover:bg-gray-100"
              onClick={() => ref.current?.close()}
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>
          {children}
        </div>
      </dialog>
    </>
  );
}
