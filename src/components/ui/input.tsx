import type { InputHTMLAttributes, Ref } from 'react';
import { cn } from './cn';

export const controlClass =
  'block w-full rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-900 shadow-sm ' +
  'placeholder:text-gray-400 focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-blue-600 ' +
  'disabled:bg-gray-100 disabled:text-gray-500 aria-[invalid=true]:border-red-500';

export function Input({ className, type = 'text', ...rest }: InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }) {
  return <input type={type} className={cn(controlClass, className)} {...rest} />;
}
