import type { ActionResult } from '@/lib/actions/result';
import { Alert } from './alert';

/**
 * Renders the result of a useActionState action. An idle result (ok with an empty message) renders nothing.
 * Store errors are shown verbatim, with the store's detail lines (screens.md §2).
 */
export function FormMessage({ result }: { result: ActionResult }) {
  if (result.ok) {
    return result.message ? <Alert tone="success">{result.message}</Alert> : null;
  }
  const { message, details, code } = result.error;
  return (
    <Alert tone="danger">
      <p>{message}</p>
      {details && details.length > 0 ? (
        <ul className="mt-1 list-disc pl-5 text-xs">
          {details.map((d, i) => (
            <li key={i}>{d}</li>
          ))}
        </ul>
      ) : null}
      {code ? <p className="mt-1 font-mono text-xs opacity-75">{code}</p> : null}
    </Alert>
  );
}
