'use client';

import { useRef, useState } from 'react';
import { Button } from './button';
import { Input } from './input';

export type CopyOutcome = 'copied' | 'selected';

/** The parts of the browser `copyText` uses (injected in tests). */
export interface CopyEnv {
  /** navigator.clipboard.writeText; undefined in an insecure context (plain http on a host other than localhost) */
  writeText?: ((text: string) => Promise<void>) | undefined;
  /** document.execCommand('copy') on the current selection */
  execCopy: () => boolean;
}

/**
 * Copies `value`: the async clipboard first, then `execCommand('copy')` on the selected input. When neither works
 * the input is left focused and selected and the outcome is 'selected', so the caller can say "press Ctrl/Cmd+C".
 */
export async function copyText(value: string, input: Pick<HTMLInputElement, 'focus' | 'select'> | null, env: CopyEnv): Promise<CopyOutcome> {
  if (env.writeText) {
    try {
      await env.writeText(value);
      return 'copied';
    } catch {
      // permission denied: fall through to the selection
    }
  }
  input?.focus();
  input?.select();
  try {
    if (input && env.execCopy()) return 'copied';
  } catch {
    // execCommand unavailable
  }
  return 'selected';
}

/** Read-only input with a Copy button; without clipboard access the value is selected and the user is told so. */
export function CopyField({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<CopyOutcome | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  async function copy() {
    const outcome = await copyText(value, ref.current, {
      writeText: navigator.clipboard ? (text) => navigator.clipboard.writeText(text) : undefined,
      execCopy: () => document.execCommand('copy'),
    });
    setState(outcome);
    if (outcome === 'copied') setTimeout(() => setState(null), 1500);
  }
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <Input ref={ref} readOnly aria-label={label} value={value} onFocus={(e) => e.currentTarget.select()} />
        <Button size="sm" onClick={copy} aria-label={`Copy ${label}`}>
          {state === 'copied' ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <p className="text-xs text-amber-800" role="status">
        {state === 'selected' ? 'Could not copy automatically. The link is selected: press Ctrl+C (Cmd+C on a Mac).' : ''}
      </p>
    </div>
  );
}
