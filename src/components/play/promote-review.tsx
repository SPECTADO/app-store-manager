import { promoteToTrackAction } from '@/app/(app)/products/[productId]/channels/google/actions';
import { ConfirmAction } from '@/components/product/confirm-action';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import type { PromoteReview as Review } from '@/lib/services/play-tracks';

/** Planner dry-run (what is sent, what is replaced) and the C1 confirmation that posts `expectSuperseded`. */
export function PromoteReview({ storeAppId, review, notes }: { storeAppId: string; review: Review; notes?: string }) {
  return (
    <Card>
      <CardHeader title={`Promote ${review.candidate.label} to ${review.track}`} />
      <CardBody className="space-y-3 text-sm">
        <div>
          <p className="font-medium">Will be sent to {review.track}</p>
          <ul className="list-disc pl-5">
            {review.sent.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </div>
        <div>
          <p className="font-medium">Will be replaced</p>
          {review.superseded.length === 0 ? (
            <p className="text-gray-500">Nothing: the track has no other release.</p>
          ) : (
            <ul className="list-disc pl-5">
              {review.superseded.map((s) => (
                <li key={s}>Replaces {s}</li>
              ))}
            </ul>
          )}
        </div>
        <ConfirmAction
          action={promoteToTrackAction}
          triggerLabel="Promote"
          title={`Promote to ${review.track}`}
          confirmLabel="Promote"
          fields={{
            storeAppId,
            versionCode: review.versionCode,
            track: review.track,
            notes: notes ?? '',
            expectSuperseded: JSON.stringify(review.supersededKeys),
          }}
        >
          <p>
            Sends: build <strong>{review.candidate.label}</strong> as the completed release of <strong>{review.track}</strong>.
          </p>
          {review.superseded.map((s) => (
            <p key={s}>Replaces {s}</p>
          ))}
          <p className="text-xs text-gray-600">Committed with ERROR_IF_IN_REVIEW: it fails if any change of the app is already in review.</p>
        </ConfirmAction>
      </CardBody>
    </Card>
  );
}
