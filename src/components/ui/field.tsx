import type { ReactNode } from 'react';
import { cn } from './cn';

export interface FieldProps {
  /** id of the control; the label points at it */
  htmlFor: string;
  label: string;
  hint?: ReactNode;
  /** zod field errors from ActionResult.error.fieldErrors[name] */
  error?: string[];
  className?: string;
  children: ReactNode;
}

/** Label + control + hint + error. The control should set aria-invalid / aria-describedby itself when needed. */
export function Field({ htmlFor, label, hint, error, className, children }: FieldProps) {
  const first = error?.[0];
  return (
    <div className={cn('space-y-1', className)}>
      <label htmlFor={htmlFor} className="block text-sm font-medium text-gray-800">
        {label}
      </label>
      {children}
      {hint ? <p className="text-xs text-gray-500">{hint}</p> : null}
      {first ? (
        <p id={`${htmlFor}-error`} role="alert" className="text-xs text-red-700">
          {first}
        </p>
      ) : null}
    </div>
  );
}
