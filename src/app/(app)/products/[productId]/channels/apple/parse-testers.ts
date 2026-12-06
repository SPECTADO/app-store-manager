import { z } from 'zod';
import type { AppleTesterInput } from '@/lib/stores/apple/types';

/** At most this many testers per add (the batch limit of runStoreBatch). */
export const MAX_TESTERS_PER_ADD = 50;

const email = z.email('Enter valid email addresses');
const name = z.string().max(100, 'Names are limited to 100 characters');

export type ParsedTesters = { ok: true; testers: AppleTesterInput[] } | { ok: false; message: string };

/**
 * One tester per line, `email[, first name[, last name]]`; lines are split on newlines and `;`, trimmed,
 * blank lines skipped, duplicate emails (case-insensitive) kept once. 1..50 testers, every email valid.
 */
export function parseTesterLines(text: string): ParsedTesters {
  const seen = new Set<string>();
  const testers: AppleTesterInput[] = [];
  for (const raw of text.split(/[\n;]/)) {
    const line = raw.trim();
    if (!line) continue;
    const [addr = '', first = '', ...rest] = line.split(',').map((p) => p.trim());
    const last = rest.join(' ').trim();
    const parsedEmail = email.safeParse(addr);
    if (!parsedEmail.success) return { ok: false, message: `Not a valid email address: ${addr.slice(0, 80)}` };
    if (!name.safeParse(first).success || !name.safeParse(last).success) {
      return { ok: false, message: `Names are limited to 100 characters (${addr})` };
    }
    const key = parsedEmail.data.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    testers.push({ email: parsedEmail.data, ...(first ? { firstName: first } : {}), ...(last ? { lastName: last } : {}) });
  }
  if (testers.length === 0) return { ok: false, message: 'Enter at least one email address' };
  if (testers.length > MAX_TESTERS_PER_ADD) return { ok: false, message: `Add at most ${MAX_TESTERS_PER_ADD} testers at once` };
  return { ok: true, testers };
}
