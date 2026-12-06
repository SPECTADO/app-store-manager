'use client';

import { useActionState, useState, useTransition } from 'react';
import {
  createAppleAccountAction,
  createGoogleAccountAction,
  mockCredentialsAction,
} from '@/app/(app)/admin/accounts/actions';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Field } from '@/components/ui/field';
import { FormMessage } from '@/components/ui/form-message';
import { Input } from '@/components/ui/input';
import { SubmitButton } from '@/components/ui/submit-button';
import { idleResult } from '@/lib/actions/result';
import { BUCKET_HELP } from '@/lib/domain/stats/labels';
import { DEVELOPER_ID_HELP } from './developer-id-form';
import { AppleSecretFields, GoogleSecretField } from './secret-fields';

type Fill = { apple: { issuerId: string; keyId: string; p8: string } | null; google: string | null };

/** `mockMode` is decided by the server page; the fill action refuses in live mode regardless. */
export function AccountForm({
  store,
  mockMode,
  statsEnabled = true,
}: {
  store: 'apple' | 'google';
  mockMode: boolean;
  /** false (STATS_ENABLED=off) hides the bucket field */
  statsEnabled?: boolean;
}) {
  const [result, formAction] = useActionState(store === 'apple' ? createAppleAccountAction : createGoogleAccountAction, idleResult);
  const [fill, setFill] = useState<Fill>({ apple: null, google: null });
  const [fillError, setFillError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const errors = result.ok ? {} : (result.error.fieldErrors ?? {});

  const fillMock = () =>
    startTransition(async () => {
      const r = await mockCredentialsAction();
      if (r.ok) {
        setFillError(null);
        setFill({ apple: r.apple, google: r.google.secret });
      } else setFillError(r.message);
    });

  return (
    <Card>
      <CardHeader title={store === 'apple' ? 'Apple App Store Connect key' : 'Google Play service account'} />
      <CardBody>
        <form action={formAction} className="max-w-xl space-y-4">
          <Field htmlFor={`${store}-label`} label="Label" error={errors.label} hint="A name for this account, e.g. the team name">
            <Input id={`${store}-label`} name="label" required maxLength={100} />
          </Field>
          {store === 'apple' ? (
            <AppleSecretFields errors={errors} idPrefix="apple" fill={fill.apple} />
          ) : (
            <>
              <GoogleSecretField errors={errors} idPrefix="google" fill={fill.google} />
              <Field
                htmlFor="google-developer-id"
                label="Developer ID (optional)"
                error={errors.developerId}
                hint={DEVELOPER_ID_HELP}
              >
                <Input
                  id="google-developer-id"
                  name="developerId"
                  inputMode="numeric"
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono text-xs"
                />
              </Field>
              {statsEnabled ? (
              <Field htmlFor="google-bucket" label="Cloud Storage bucket id (optional)" error={errors.gcsBucketId} hint={BUCKET_HELP}>
                <Input
                  id="google-bucket"
                  name="gcsBucketId"
                  placeholder="pubsite_prod_rev_0123456789"
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono text-xs"
                />
              </Field>
              ) : null}
            </>
          )}
          <FormMessage result={result} />
          {fillError ? <p className="text-sm text-red-700">{fillError}</p> : null}
          <div className="flex flex-wrap gap-2">
            <SubmitButton pendingLabel="Testing connection…">Test connection and save</SubmitButton>
            {mockMode ? (
              <Button onClick={fillMock} disabled={pending}>
                Fill with throwaway mock credentials
              </Button>
            ) : null}
          </div>
        </form>
      </CardBody>
    </Card>
  );
}
