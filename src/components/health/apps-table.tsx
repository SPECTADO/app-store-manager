import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { Card, CardHeader } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { SyncAge } from '@/components/ui/sync-age';
import { Table, TBody, Td, Th, THead, Tr } from '@/components/ui/table';
import type { AppHealthView } from '@/lib/services/health';
import { formatDuration } from './format';
import { MockControls } from './mock-controls';

export interface AppsTableProps {
  apps: AppHealthView[];
  now: number;
  /** mock mode and an admin: show the review controls */
  mockControls: boolean;
}

export function AppsTable({ apps, now, mockControls }: AppsTableProps) {
  return (
    <Card>
      <CardHeader title="Linked apps" />
      {apps.length === 0 ? (
        <div className="p-4">
          <EmptyState title="No linked apps yet" />
        </div>
      ) : (
        <Table>
          <THead>
            <Tr>
              <Th>App</Th>
              <Th>Account</Th>
              <Th>Snapshot</Th>
              <Th>Last attempt</Th>
              <Th>Error</Th>
              {mockControls ? <Th>Mock review</Th> : null}
            </Tr>
          </THead>
          <TBody>
            {apps.map((a) => (
              <Tr key={a.id}>
                <Td>
                  <Link href={`/products/${a.productId}`} className="font-medium text-blue-700 hover:underline">
                    {a.productName}
                  </Link>
                  <p className="text-xs text-gray-500">
                    {a.store} · {a.name}
                  </p>
                </Td>
                <Td>{a.accountLabel}</Td>
                <Td>
                  <SyncAge
                    hasSnapshot={a.hasSnapshot}
                    status={a.status ?? 'ok'}
                    fetchedAt={a.dataFetchedAt}
                    now={now}
                  />
                </Td>
                <Td>{a.durationMs === null ? '-' : formatDuration(a.durationMs)}</Td>
                <Td>
                  {a.errorMessage ? (
                    <span title={a.errorMessage}>
                      <Badge tone="danger">{a.errorKind}</Badge>{' '}
                      <span className="text-xs text-gray-600">{a.errorMessage}</span>
                    </span>
                  ) : (
                    '-'
                  )}
                </Td>
                {mockControls ? (
                  <Td>
                    <MockControls storeAppId={a.id} />
                  </Td>
                ) : null}
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
    </Card>
  );
}
