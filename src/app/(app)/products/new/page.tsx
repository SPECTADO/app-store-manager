import { CreateProductForm } from '@/components/products/product-forms';
import { Card, CardBody } from '@/components/ui/card';
import { requireAdmin } from '@/lib/auth/guards';

export const dynamic = 'force-dynamic';

export default async function NewProductPage() {
  await requireAdmin();
  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">New product</h1>
      <Card>
        <CardBody className="space-y-3">
          <p className="text-sm text-gray-600">A product groups one Apple app and one Google Play app. You link the apps on the next screen.</p>
          <CreateProductForm />
        </CardBody>
      </Card>
    </div>
  );
}
