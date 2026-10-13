'use client';

import { type ChangeEvent, useState } from 'react';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

export type Errors = Record<string, string[]>;

/** Reads a chosen file into the textarea so the user does not have to paste a key. */
function FileOrPaste({
  id,
  name,
  label,
  accept,
  value,
  onChange,
  error,
  hint,
}: {
  id: string;
  name: string;
  label: string;
  accept: string;
  value: string;
  onChange: (v: string) => void;
  error?: string[];
  hint?: string;
}) {
  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) onChange(await file.text());
  };
  return (
    <Field htmlFor={id} label={label} error={error} hint={hint}>
      <input type="file" accept={accept} onChange={onFile} className="mb-1 block text-xs" aria-label={`${label} file`} />
      <Textarea
        id={id}
        name={name}
        rows={6}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete="off"
        spellCheck={false}
        className="font-mono text-xs"
        aria-invalid={error ? true : undefined}
      />
    </Field>
  );
}

export function AppleSecretFields({
  errors,
  idPrefix,
  initialKeyId,
  fill,
}: {
  errors: Errors;
  idPrefix: string;
  /** replace: the Key ID is fixed to the stored one */
  /** prefilled, editable (key rotation within the same team) */
  initialKeyId?: string;
  fill?: { issuerId: string; keyId: string; p8: string } | null;
}) {
  const [issuerId, setIssuerId] = useState('');
  const [keyId, setKeyId] = useState(initialKeyId ?? '');
  const [p8, setP8] = useState('');
  // A mock fill arrives as a prop; adopt it once per new value (state derived during render).
  const [seen, setSeen] = useState<typeof fill>(null);
  if (fill && fill !== seen) {
    setSeen(fill);
    setIssuerId(fill.issuerId);
    setKeyId(fill.keyId);
    setP8(fill.p8);
  }
  return (
    <>
      <Field htmlFor={`${idPrefix}-issuer`} label="Issuer ID" error={errors.issuerId} hint="UUID, shown on App Store Connect > Users and Access > Integrations">
        <Input id={`${idPrefix}-issuer`} name="issuerId" value={issuerId} onChange={(e) => setIssuerId(e.target.value)} autoComplete="off" />
      </Field>
      <Field htmlFor={`${idPrefix}-keyid`} label="Key ID" error={errors.keyId} hint="10 uppercase letters or digits">
        <Input
          id={`${idPrefix}-keyid`}
          name="keyId"
          value={keyId}
          onChange={(e) => setKeyId(e.target.value)}
          autoComplete="off"
        />
      </Field>
      <FileOrPaste
        id={`${idPrefix}-p8`}
        name="p8"
        label="Private key (.p8)"
        accept=".p8,.pem,text/plain"
        value={p8}
        onChange={setP8}
        error={errors.p8}
        hint="Never shown again after saving"
      />
    </>
  );
}

export function GoogleSecretField({
  errors,
  idPrefix,
  fill,
}: {
  errors: Errors;
  idPrefix: string;
  fill?: string | null;
}) {
  const [json, setJson] = useState('');
  const [seen, setSeen] = useState<string | null | undefined>(null);
  if (fill && fill !== seen) {
    setSeen(fill);
    setJson(fill);
  }
  return (
    <FileOrPaste
      id={`${idPrefix}-json`}
      name="secret"
      label="Service-account JSON"
      accept=".json,application/json"
      value={json}
      onChange={setJson}
      error={errors.secret}
      hint="Never shown again after saving"
    />
  );
}
