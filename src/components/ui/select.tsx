import type { SelectHTMLAttributes } from 'react';
import { cn } from './cn';
import { controlClass } from './input';

/** Native <select>; pass <option> children. */
export function Select({ className, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select className={cn(controlClass, 'pr-8', className)} {...rest} />;
}
