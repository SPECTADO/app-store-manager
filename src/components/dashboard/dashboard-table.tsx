import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { TBody, THead, Table, Td, Th, Tr } from '@/components/ui/table';
import type { DashboardRow } from '@/lib/domain/dashboard';
import { StoreCell } from './store-cell';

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
              <Td className="w-48">
                <Link href={`/products/${r.productId}`} className="font-medium text-blue-700 hover:underline">
                  {r.name}
                </Link>
                {r.attention > 0 ? (
                  <div className="mt-1">
                    <Badge tone="warning">{r.attention} need attention</Badge>
                  </div>
                ) : null}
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
