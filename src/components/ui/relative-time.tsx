export type TimeInput = Date | string | number;

export function toMs(t: TimeInput): number {
  return t instanceof Date ? t.getTime() : typeof t === 'number' ? t : Date.parse(t);
}

/** Wall clock for server components (kept out of component bodies; render-time only). */
export function currentTime(): number {
  return Date.now();
}

/** "just now", "4 min ago", "3 h ago", "2 d ago"; future times read "in 4 min". Pure, for tests and server render. */
export function formatRelative(t: TimeInput, now: number): string {
  const diff = now - toMs(t);
  const abs = Math.abs(diff);
  const future = diff < 0;
  let text: string;
  if (abs < 45_000) return 'just now';
  if (abs < 3_600_000) text = `${Math.max(1, Math.round(abs / 60_000))} min`;
  else if (abs < 86_400_000) text = `${Math.round(abs / 3_600_000)} h`;
  else text = `${Math.round(abs / 86_400_000)} d`;
  return future ? `in ${text}` : `${text} ago`;
}

export interface RelativeTimeProps {
  value: TimeInput;
  /** injectable for tests; defaults to the render time */
  now?: number;
}

/** Server-rendered relative time with the absolute ISO time in the tooltip. */
export function RelativeTime({ value, now }: RelativeTimeProps) {
  const at = now ?? currentTime();
  const ms = toMs(value);
  if (Number.isNaN(ms)) return <span>unknown</span>;
  const iso = new Date(ms).toISOString();
  return (
    <time dateTime={iso} title={iso}>
      {formatRelative(ms, at)}
    </time>
  );
}
