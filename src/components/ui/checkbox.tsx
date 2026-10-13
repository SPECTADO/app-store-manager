import type { InputHTMLAttributes, ReactNode } from 'react';
import { cn } from './cn';

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {
  label: ReactNode;
}

export function Checkbox({ label, className, ...rest }: CheckboxProps) {
  return (
    <label className={cn('inline-flex items-center gap-2 text-sm text-gray-800', className)}>
      <input
        type="checkbox"
        className="size-4 rounded border-gray-300 text-blue-600 focus-visible:outline-2 focus-visible:outline-blue-600"
        {...rest}
      />
      {label}
    </label>
  );
}
