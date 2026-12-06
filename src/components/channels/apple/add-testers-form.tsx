'use client';

import { useActionState, useEffect, useRef } from 'react';
import { addTestersAction } from '@/app/(app)/products/[productId]/channels/apple/actions';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Field } from '@/components/ui/field';
import { FormMessage } from '@/components/ui/form-message';
import { keepFormOnSubmit } from '@/components/ui/keep-form';
import { SubmitButton } from '@/components/ui/submit-button';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { type ActionResult, type ActionResultItem, idleResult } from '@/lib/actions/result';

const STATUS_TONE = { ok: 'success', refused: 'warning', error: 'danger', skipped: 'neutral' } as const;

/** Per-email outcome table of a batch add. */
export function TesterResults({ items }: { items: ActionResultItem[] }) {
  return (
    <Table>
      <THead>
        <Tr>
          <Th>Email</Th>
          <Th>Result</Th>
        </Tr>
      </THead>
      <TBody>
        {items.map((i) => (
          <Tr key={i.label}>
            <Td>{i.label}</Td>
            <Td>
              <Badge tone={STATUS_TONE[i.status as keyof typeof STATUS_TONE] ?? 'neutral'}>{i.status}</Badge>
              {i.message ? <span className="ml-2 text-xs text-gray-600">{i.message}</span> : null}
            </Td>
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}

/** Multi-email add: one tester per line, `email[, first name[, last name]]`. Shows one result row per email. */
export function AddTestersForm({ storeAppId, groupId, isInternal }: { storeAppId: string; groupId: string; isInternal: boolean }) {
  const [result, dispatch, pending] = useActionState<ActionResult, FormData>(addTestersAction, idleResult);
  const formRef = useRef<HTMLFormElement>(null);
  const items = result.ok ? result.items : undefined;
  const partial = !!items && items.some((i) => i.status !== 'ok');
  // The pasted list is cleared only when every tester was added: after an error or a partial result it stays, so
  // one bad line does not cost the whole list (keepFormOnSubmit skips React's reset of the form).
  const allAdded = result.ok && result.message !== '' && !partial;
  useEffect(() => {
    if (allAdded) formRef.current?.reset();
  }, [allAdded, result]);
  return (
    <form ref={formRef} action={dispatch} onSubmit={keepFormOnSubmit(dispatch)} className="space-y-2">
      <input type="hidden" name="storeAppId" value={storeAppId} />
      <input type="hidden" name="groupId" value={groupId} />
      <Field htmlFor="tester-lines" label="Add testers (one per line: email, first name, last name)">
        <Textarea id="tester-lines" name="testers" rows={4} required placeholder="jane@example.com, Jane, Doe" />
      </Field>
      {isInternal ? <p className="text-xs text-gray-500">Internal groups accept only App Store Connect users.</p> : null}
      <SubmitButton pendingLabel="Adding…" pending={pending}>
        Add testers
      </SubmitButton>
      {items ? (
        <div className="space-y-2">
          <Alert tone={partial ? 'warning' : 'success'}>{result.ok ? result.message : ''}</Alert>
          <TesterResults items={items} />
        </div>
      ) : (
        <FormMessage result={result} />
      )}
    </form>
  );
}
