import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const DRIZZLE = path.resolve(__dirname, '../../drizzle');

describe('migration 0003 (backup target, ADR-0022)', () => {
  it('adds exactly the backup_target table', () => {
    const statements = readFileSync(path.join(DRIZZLE, '0003_backup_target.sql'), 'utf8')
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements.map((s) => /^CREATE TABLE `\w+`/.exec(s)?.[0])).toEqual(['CREATE TABLE `backup_target`']);
  });
});
