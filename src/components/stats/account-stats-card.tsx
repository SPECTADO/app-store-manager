import type { ReactNode } from 'react';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { APPLE_ACCOUNT_STATS_NOTE } from '@/lib/domain/stats/labels';

export interface AccountStatsCardProps {
  store: 'apple' | 'google';
  /** the bucket editor (Google), injected so the card stays pure */
  bucketForm?: ReactNode;
}

/** Account detail card "Usage stats": the bucket field (Google) or the Admin-role note (Apple). */
export function AccountStatsCard({ store, bucketForm }: AccountStatsCardProps) {
  return (
    <Card>
      <CardHeader title="Usage stats" />
      <CardBody className="space-y-3 text-sm">
        {store === 'apple' ? <p>{APPLE_ACCOUNT_STATS_NOTE}</p> : bucketForm}
      </CardBody>
    </Card>
  );
}
