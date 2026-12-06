'use client';

import { useState } from 'react';
import { Button } from './button';
import { Input } from './input';

/** Read-only input with a Copy button (navigator.clipboard). */
export function CopyField({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard unavailable (insecure context): the value stays selectable in the input
    }
  }
  return (
    <div className="flex items-center gap-2">
      <Input readOnly aria-label={label} value={value} onFocus={(e) => e.currentTarget.select()} />
      <Button size="sm" onClick={copy} aria-label={`Copy ${label}`}>
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}
