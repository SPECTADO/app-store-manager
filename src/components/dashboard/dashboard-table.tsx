import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import type { DashboardRow } from '@/lib/domain/dashboard';
import { StoreCell } from './store-cell';

/** Cached store icon (Apple preferred, ADR-0020); a blank tile keeps names aligned when there is none. */
function ProductIcon({ src }: { src: string | null }) {
  const box = 'size-8 shrink-0 rounded-lg border border-gray-200';
  // a plain <img>: next/image would fetch the cookie-protected /icons route server-side without the session
  // eslint-disable-next-line @next/next/no-img-element
  return src ? <img src={src} alt="" width={32} height={32} className={`${box} object-cover`} /> : <div className={`${box} bg-gray-100`} aria-hidden />;
}

/** One row per product: Apple | Google (screens.md §3). Rows arrive sorted (attention desc, then name). */
export function DashboardTable({ rows, now }: { rows: DashboardRow[]; now: number }) {
  return (
    <Card>
      <Table>
        <THead>
          <Tr>
            <Th>Product</Th>
            <Th>Apple</Th>
            <Th>Google</Th>
          </Tr>
        </THead>
        <TBody>
          {rows.map((r) => (
            <Tr key={r.productId}>
              <Td className="w-56">
                <div className="flex items-start gap-2">
                  <ProductIcon src={r.iconUrl} />
                  <div className="min-w-0">
                    <Link href={`/products/${r.productId}`} className="font-medium text-blue-700 hover:underline">
                      {r.name}
                    </Link>
                    {r.attention > 0 ? (
                      <div className="mt-1">
                        <Badge tone="warning">{r.attention} need attention</Badge>
                      </div>
                    ) : null}
                  </div>
                </div>
              </Td>
              <Td>
                <StoreCell cell={r.apple} productId={r.productId} now={now} />
              </Td>
              <Td>
                <StoreCell cell={r.google} productId={r.productId} now={now} />
              </Td>
            </Tr>
          ))}
        </TBody>
      </Table>
    </Card>
  );
}
