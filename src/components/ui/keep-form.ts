'use client';

import { type FormEvent, startTransition } from 'react';

/**
 * `onSubmit` for a form whose inputs must survive a failed action. React resets the uncontrolled fields of a form
 * once its function `action` settles, also when the action returns an error result. Dispatching the action here,
 * inside a transition, skips that reset: what the user typed stays, and the caller resets the form itself when the
 * result is ok. Keep `action={dispatch}` on the form as well: it is the path without JavaScript. The pending state
 * comes from `useActionState` (pass it to SubmitButton `pending`), not from the form status.
 */
export function keepFormOnSubmit(dispatch: (form: FormData) => void) {
  return (e: FormEvent<HTMLFormElement>): void => {
    e.preventDefault();
    const submitter = (e.nativeEvent as SubmitEvent).submitter;
    const form = new FormData(e.currentTarget, submitter);
    startTransition(() => {
      dispatch(form);
    });
  };
}
