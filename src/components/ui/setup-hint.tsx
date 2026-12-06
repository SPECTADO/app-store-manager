import { Card, CardBody } from './card';

/** A neutral (not red) card telling the user what to set up: title, numbered steps, optional link. */
export function SetupHint({
  title,
  steps,
  href,
  hrefLabel,
}: {
  title: string;
  steps: string[];
  href?: string;
  hrefLabel?: string;
}) {
  return (
    <Card>
      <CardBody className="space-y-2">
        <p className="text-sm font-semibold text-gray-900">{title}</p>
        <ol className="list-decimal space-y-1 pl-5 text-sm text-gray-700">
          {steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
        {href ? (
          <a href={href} target="_blank" rel="noreferrer" className="text-sm text-blue-700 hover:underline">
            {hrefLabel ?? 'Open'}
          </a>
        ) : null}
      </CardBody>
    </Card>
  );
}
