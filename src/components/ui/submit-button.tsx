'use client';

import { useFormStatus } from 'react-dom';
import { Button, type ButtonProps } from './button';

/**
 * Submit button that disables itself while the enclosing form's action is pending. `pending` is for forms that
 * dispatch their action themselves (keepFormOnSubmit), where the form status is not set.
 */
export function SubmitButton({
  children,
  disabled,
  pendingLabel,
  pending: dispatched = false,
  ...rest
}: ButtonProps & { pendingLabel?: string; pending?: boolean }) {
  const status = useFormStatus();
  const pending = status.pending || dispatched;
  return (
    <Button type="submit" variant="primary" disabled={disabled || pending} aria-busy={pending} {...rest}>
      {pending && pendingLabel ? pendingLabel : children}
    </Button>
  );
}
