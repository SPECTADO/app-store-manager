'use client';

import { useActionState } from 'react';
import {
  createProductAction,
  deleteProductAction,
  linkAppleAppAction,
  linkGoogleAppAction,
  renameProductAction,
  setManagedPublishingAction,
  unlinkStoreAppAction,
} from '@/app/(app)/products/actions';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Field } from '@/components/ui/field';
import { FormMessage } from '@/components/ui/form-message';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { SubmitButton } from '@/components/ui/submit-button';
import { idleResult } from '@/lib/actions/result';

const fieldErrors = (r: { ok: boolean; error?: { fieldErrors?: Record<string, string[]> } }) =>
  r.ok ? {} : (r.error?.fieldErrors ?? {});

export function CreateProductForm() {
  const [result, action] = useActionState(createProductAction, idleResult);
  const errors = fieldErrors(result);
  return (
    <form action={action} className="max-w-md space-y-3">
      <Field htmlFor="product-name" label="Product name" error={errors.name}>
        <Input id="product-name" name="name" required maxLength={100} />
      </Field>
      <FormMessage result={result} />
      <SubmitButton pendingLabel="Creating…">Create product</SubmitButton>
    </form>
  );
}

export function RenameProductForm({ productId, name }: { productId: string; name: string }) {
  const [result, action] = useActionState(renameProductAction, idleResult);
  const errors = fieldErrors(result);
  return (
    <form action={action} className="space-y-2">
      <input type="hidden" name="productId" value={productId} />
      <div className="flex max-w-md items-end gap-2">
        <Field htmlFor="rename-product" label="Name" className="flex-1" error={errors.name}>
          <Input id="rename-product" name="name" defaultValue={name} required maxLength={100} />
        </Field>
        <SubmitButton variant="secondary" pendingLabel="Saving…">
          Rename
        </SubmitButton>
      </div>
      <FormMessage result={result} />
    </form>
  );
}

export interface AppOption {
  id: string;
  name: string;
  detail: string;
  disabled?: boolean;
}

export function LinkAppleForm({ productId, accountId, apps }: { productId: string; accountId: string; apps: AppOption[] }) {
  const [result, action] = useActionState(linkAppleAppAction, idleResult);
  const errors = fieldErrors(result);
  const free = apps.filter((a) => !a.disabled);
  return (
    <form action={action} className="max-w-md space-y-3">
      <input type="hidden" name="productId" value={productId} />
      <input type="hidden" name="accountId" value={accountId} />
      <Field htmlFor="apple-app" label="App" error={errors.appId} hint="Apps already linked elsewhere are disabled">
        <Select id="apple-app" name="appId" required defaultValue="">
          <option value="" disabled>
            Select an app…
          </option>
          {apps.map((a) => (
            <option key={a.id} value={a.id} disabled={a.disabled}>
              {a.name} ({a.detail}){a.disabled ? ' - already linked' : ''}
            </option>
          ))}
        </Select>
      </Field>
      <FormMessage result={result} />
      <SubmitButton disabled={free.length === 0} pendingLabel="Linking…">
        Link Apple app
      </SubmitButton>
    </form>
  );
}

export function LinkGoogleForm({
  productId,
  accounts,
  suggestedPackage,
}: {
  productId: string;
  accounts: { id: string; label: string }[];
  suggestedPackage?: string;
}) {
  const [result, action] = useActionState(linkGoogleAppAction, idleResult);
  const errors = fieldErrors(result);
  return (
    <form action={action} className="max-w-md space-y-3">
      <input type="hidden" name="productId" value={productId} />
      <Field htmlFor="google-account" label="Account" error={errors.accountId}>
        <Select id="google-account" name="accountId" required defaultValue={accounts.length === 1 ? accounts[0]?.id : ''}>
          <option value="" disabled>
            Select an account…
          </option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        htmlFor="google-package"
        label="Package name"
        error={errors.packageName}
        hint={suggestedPackage ? 'Suggested from the linked Apple app' : 'Verified against Google Play before linking'}
      >
        <Input id="google-package" name="packageName" required defaultValue={suggestedPackage} autoComplete="off" />
      </Field>
      <Field htmlFor="google-label" label="Label (optional)" error={errors.label} hint="Play does not return a name; this is what you see in the app">
        <Input id="google-label" name="label" maxLength={100} />
      </Field>
      <FormMessage result={result} />
      <SubmitButton disabled={accounts.length === 0} pendingLabel="Verifying…">
        Link Google Play app
      </SubmitButton>
    </form>
  );
}

export function ManagedPublishingForm({
  storeAppId,
  value,
}: {
  storeAppId: string;
  value: 'unknown' | 'on' | 'off';
}) {
  const [result, action] = useActionState(setManagedPublishingAction, idleResult);
  return (
    <form action={action} className="space-y-2">
      <input type="hidden" name="storeAppId" value={storeAppId} />
      <div className="flex max-w-md items-end gap-2">
        <Field
          htmlFor={`managed-${storeAppId}`}
          label="Managed publishing"
          className="flex-1"
          hint="Play does not expose this setting; it is set to 'on' automatically when an approved-but-unpublished release is seen"
        >
          <Select id={`managed-${storeAppId}`} name="value" defaultValue={value}>
            <option value="unknown">unknown</option>
            <option value="on">on</option>
            <option value="off">off</option>
          </Select>
        </Field>
        <SubmitButton variant="secondary" pendingLabel="Saving…">
          Save
        </SubmitButton>
      </div>
      <FormMessage result={result} />
    </form>
  );
}

export function UnlinkAppButton({ storeAppId, name }: { storeAppId: string; name: string }) {
  const [result, action] = useActionState(unlinkStoreAppAction, idleResult);
  return (
    <div className="space-y-2">
      <ConfirmDialog
        action={action}
        triggerLabel="Unlink"
        title={`Unlink ${name}`}
        confirmLabel="Unlink"
        confirmVariant="danger"
        fields={{ storeAppId }}
      >
        <p>The app leaves this product and its snapshot is dropped. The audit log keeps its entries. You can link it again later.</p>
      </ConfirmDialog>
      <FormMessage result={result} />
    </div>
  );
}

export function DeleteProductButton({ productId, name }: { productId: string; name: string }) {
  const [result, action] = useActionState(deleteProductAction, idleResult);
  return (
    <div className="space-y-2">
      <ConfirmDialog
        action={action}
        triggerLabel="Delete product"
        title={`Delete ${name}`}
        confirmLabel="Delete"
        confirmVariant="danger"
        mode="c2"
        token={name}
        fields={{ productId }}
      >
        <p>Deletes the product, unlinks its apps and drops their snapshots. Nothing changes in the stores. The audit log keeps its entries.</p>
      </ConfirmDialog>
      <FormMessage result={result} />
    </div>
  );
}
