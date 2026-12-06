import { Card, CardBody, CardHeader } from '@/components/ui/card';
import type { PlayChannelView } from '@/lib/services/play-tracks';

export const PLAY_TESTERS_TEXT = 'Individual testers and email lists are managed in Play Console; the API exposes only Google Groups.';

/** Read-only tester Google Groups of a track, with the API-limit text and a Play Console link. */
export function TestersCard({ testers, consoleUrl }: { testers: PlayChannelView['testers']; consoleUrl: string }) {
  return (
    <Card>
      <CardHeader title="Testers" />
      <CardBody className="space-y-2 text-sm">
        {'error' in testers ? (
          <p className="text-red-700">{testers.error}</p>
        ) : testers.googleGroups.length === 0 ? (
          <p className="text-gray-500">No Google Groups on this track.</p>
        ) : (
          <ul className="list-disc pl-5">
            {testers.googleGroups.map((g) => (
              <li key={g}>{g}</li>
            ))}
          </ul>
        )}
        <p className="text-xs text-gray-500">
          {PLAY_TESTERS_TEXT}{' '}
          <a href={consoleUrl} target="_blank" rel="noreferrer" className="text-blue-700 hover:underline">
            Open Play Console
          </a>
        </p>
      </CardBody>
    </Card>
  );
}
