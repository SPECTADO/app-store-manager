import Link from 'next/link';
import { notFound } from 'next/navigation';
import { z } from 'zod';
import type { StoreAppRow } from '@/db/schema';
import { DeleteProductButton, LinkAppleForm, LinkGoogleForm, ManagedPublishingForm, RenameProductForm, UnlinkAppButton } from '@/components/products/product-forms';
import type { AppOption } from '@/components/products/product-forms';
import { Alert } from '@/components/ui/alert';
import { buttonClass } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import { Field } from '@/components/ui/field';
import { requireAdmin } from '@/lib/auth/guards';
import { getAccount, listAccountOptions, listAppleAccountApps } from '@/lib/services/accounts';
import { getProductSettings } from '@/lib/services/products';
import { isStoreError, storeErrorMessage } from '@/lib/stores/errors';

export const dynamic = 'force-dynamic';

async function appleOptions(accountId: string): Promise<{ apps: AppOption[]; error?: string }> {
  try {
    const linked = new Set(getAccount(accountId)?.linkedApps.map((a) => a.storeRef));
    const apps = await listAppleAccountApps(accountId);
    return { apps: apps.map((a) => ({ id: a.id, name: a.name, detail: a.bundleId, disabled: linked.has(a.id) })) };
  } catch (e) {
    return { apps: [], error: isStoreError(e) ? storeErrorMessage(e.toJSON()) : 'Could not load the apps of this account' };
  }
}

function AppSummary({ app }: { app: StoreAppRow }) {
  return (
    <div className="space-y-3">
      <p className="text-sm">
        <span className="font-medium">{app.name}</span>{' '}
        <span className="font-mono text-xs text-gray-600">{app.bundleId ?? app.storeRef}</span>
      </p>
      <UnlinkAppButton storeAppId={app.id} name={app.name} />
    </div>
  );
}

export default async function ProductSettingsPage({
  params,
  searchParams,
}: {
  params: Promise<{ productId: string }>;
  searchParams: Promise<{ appleAccount?: string | string[] }>;
}) {
  await requireAdmin();
  const { productId } = await params;
  const settings = getProductSettings(productId);
  if (!settings) notFound();
  const { product, apple, google } = settings;
  const rawAccount = (await searchParams).appleAccount;
  const appleAccountId = z.string().min(1).max(100).safeParse(Array.isArray(rawAccount) ? rawAccount[0] : rawAccount);
  const appleAccounts = listAccountOptions('apple');
  const googleAccounts = listAccountOptions('google');
  const chosen = appleAccountId.success ? appleAccounts.find((a) => a.id === appleAccountId.data) : undefined;
  const options = !apple && chosen ? await appleOptions(chosen.id) : null;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">{product.name}: settings</h1>
        <Link href={`/products/${product.id}`} className={buttonClass('secondary')}>
          Back to product
        </Link>
      </div>

      <Card>
        <CardHeader title="Product" />
        <CardBody>
          <RenameProductForm productId={product.id} name={product.name} />
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Apple app" />
        <CardBody className="space-y-4">
          {apple ? (
            <AppSummary app={apple} />
          ) : appleAccounts.length === 0 ? (
            <Alert tone="info">
              No Apple account yet. <Link className="underline" href="/admin/accounts/new">Add one</Link>.
            </Alert>
          ) : (
            <>
              <form method="get" className="flex max-w-md items-end gap-2">
                <Field htmlFor="apple-account" label="Account" className="flex-1">
                  <Select id="apple-account" name="appleAccount" defaultValue={chosen?.id ?? ''}>
                    <option value="" disabled>
                      Select an account…
                    </option>
                    {appleAccounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <button type="submit" className={buttonClass('secondary')}>
                  Load apps
                </button>
              </form>
              {options?.error ? <Alert tone="danger">{options.error}</Alert> : null}
              {chosen && options && !options.error ? <LinkAppleForm productId={product.id} accountId={chosen.id} apps={options.apps} /> : null}
            </>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Google Play app" />
        <CardBody className="space-y-4">
          {google ? (
            <>
              <AppSummary app={google} />
              <ManagedPublishingForm storeAppId={google.id} value={google.managedPublishing} />
            </>
          ) : googleAccounts.length === 0 ? (
            <Alert tone="info">
              No Google account yet. <Link className="underline" href="/admin/accounts/new">Add one</Link>.
            </Alert>
          ) : (
            <LinkGoogleForm productId={product.id} accounts={googleAccounts} suggestedPackage={apple?.bundleId ?? undefined} />
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Danger zone" />
        <CardBody>
          <DeleteProductButton productId={product.id} name={product.name} />
        </CardBody>
      </Card>
    </div>
  );
}
