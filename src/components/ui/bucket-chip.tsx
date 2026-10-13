import type { Bucket } from '@/lib/domain/types';
import { Badge, type Tone } from './badge';

const META: Record<Bucket | 'draft', { label: string; tone: Tone }> = {
  live: { label: 'Live', tone: 'success' },
  public_testing: { label: 'Public testing', tone: 'info' },
  private_testing: { label: 'Private testing', tone: 'info' },
  pending_review: { label: 'Pending review', tone: 'warning' },
  needs_action: { label: 'Needs action', tone: 'warning' },
  rejected: { label: 'Rejected', tone: 'danger' },
  draft: { label: 'Draft', tone: 'neutral' },
};

export function bucketLabel(bucket: Bucket | 'draft'): string {
  return META[bucket].label;
}

/** Dashboard bucket chip; `count` adds a "+N" style number. `title` carries the raw state or hint. */
export function BucketChip({
  bucket,
  count,
  title,
}: {
  bucket: Bucket | 'draft';
  count?: number;
  title?: string;
}) {
  const m = META[bucket];
  return (
    <Badge tone={m.tone} title={title}>
      {m.label}
      {count !== undefined ? ` ${count}` : ''}
    </Badge>
  );
}
