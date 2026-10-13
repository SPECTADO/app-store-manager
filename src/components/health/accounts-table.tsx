import { Badge } from '@/components/ui/badge';
import { Card, CardHeader } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { RelativeTime } from '@/components/ui/relative-time';
import { Table, TBody, Td, Th, THead, Tr } from '@/components/ui/table';
import type { AccountHealthView } from '@/lib/services/health';

export function AccountsTable({ accounts, now }: { accounts: AccountHealthView[]; now: number }) {
  return (
    <Card>
      <CardHeader title="Store accounts" />
      {accounts.length === 0 ? (
        <div className="p-4">
          <EmptyState title="No store accounts yet" />
        </div>
      ) : (
        <Table>
          <THead>
            <Tr>
              <Th>Account</Th>
              <Th>Apps</Th>
              <Th>Last ok</Th>
              <Th>Last error</Th>
              <Th>Apple rate budget</Th>
              <Th>Projected use</Th>
            </Tr>
          </THead>
          <TBody>
            {accounts.map((a) => (
              <Tr key={a.id}>
                <Td>
                  <p className="font-medium">{a.label}</p>
                  <p className="text-xs text-gray-500">
                    {a.store} · {a.keyIdentity}
                  </p>
                  {a.keyMismatch ? <Badge tone="danger">different master key</Badge> : null}
                </Td>
                <Td>{a.appCount}</Td>
                <Td>{a.lastOkAt ? <RelativeTime value={a.lastOkAt} now={now} /> : 'never'}</Td>
                <Td>
                  {a.lastError ? (
                    <span title={a.lastError.message}>
                      <Badge tone="danger">{a.lastError.kind}</Badge>{' '}
                      <span className="text-xs text-gray-600">
                        <RelativeTime value={a.lastError.at} now={now} />
                      </span>
                    </span>
                  ) : (
                    '-'
                  )}
                </Td>
                <Td>
                  {a.store === 'apple' ? (
                    <>
                      {a.rateLimit ? `${a.rateLimit.remaining} / ${a.rateLimit.limit}` : 'unknown'}
                      {a.deferredUntil && a.deferredUntil > now ? (
                        <p>
                          <Badge tone="warning">
                            deferred until <RelativeTime value={a.deferredUntil} now={now} />
                          </Badge>
                        </p>
                      ) : null}
                    </>
                  ) : (
                    'n/a'
                  )}
                </Td>
                <Td>
                  {a.projectedHourlyCalls === null ? (
                    'n/a'
                  ) : (
                    <>
                      {a.projectedHourlyCalls} calls/h ({a.projectedHourlyPercent}%){' '}
                      {a.projectionWarning ? <Badge tone="warning">raise SYNC_INTERVAL_MINUTES</Badge> : null}
                    </>
                  )}
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
    </Card>
  );
}
