import type { TextareaHTMLAttributes } from 'react';
import { cn } from './cn';
import { controlClass } from './input';

export function Textarea({ className, rows = 4, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea rows={rows} className={cn(controlClass, className)} {...rest} />;
}
