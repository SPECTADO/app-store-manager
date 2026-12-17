import { z } from 'zod';
import { runtime } from '@/lib/runtime';

/**
 * Environment (ARCHITECTURE.md §8), parsed lazily with zod and cached on the runtime object, so `next build`
 * never needs runtime secrets and resetRuntime() in tests re-reads process.env. Never print the result.
 */

const booleanString = (fallback: boolean) =>
  z
    .enum(['true', 'false', '1', '0', 'yes', 'no', ''])
    .optional()
    .transform((v) => (v === undefined || v === '' ? fallback : v === 'true' || v === '1' || v === 'yes'));

const optionalNonEmpty = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

/** 32-byte AES key: 64 hex chars, or base64 / base64url (security.md §1). */
export function parseMasterKey(raw: string): Buffer {
  const s = raw.trim();
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(s)) key = Buffer.from(s, 'hex');
  else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) key = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  else throw new Error('STORE_MANAGER_MASTER_KEY must be 64 hex chars or base64 of 32 bytes');
  if (key.length !== 32) throw new Error('STORE_MANAGER_MASTER_KEY must decode to exactly 32 bytes');
  return key;
}

/** Cron field characters croner accepts (digits, names, ranges, steps, lists, ?, L, W, #). */
const CRON_FIELD = /^[\w*?/,#-]+$/;

/** A 5-field cron expression (minute hour day-of-month month day-of-week); seconds are not allowed. */
export function isFiveFieldCron(value: string): boolean {
  const fields = value.trim().split(/\s+/);
  return fields.length === 5 && fields.every((f) => CRON_FIELD.test(f));
}

/** `url` without trailing slashes (a linear scan instead of a backtracking `/\/+$/` regex). */
export function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    STORE_MANAGER_MASTER_KEY: z
      .string({ error: 'STORE_MANAGER_MASTER_KEY is required' })
      .min(1, 'STORE_MANAGER_MASTER_KEY is required')
      .transform((v, ctx) => {
        try {
          return parseMasterKey(v);
        } catch (e) {
          ctx.addIssue({ code: 'custom', message: e instanceof Error ? e.message : 'invalid master key' });
          return z.NEVER;
        }
      }),
    STORE_MODE: z.enum(['mock', 'live']).optional(),
    DATABASE_PATH: z.string().min(1).default('./data/store-manager.db'),
    BASE_URL: z.url({ protocol: /^https?$/ }).optional(),
    BOOTSTRAP_ADMIN_EMAIL: optionalNonEmpty,
    BOOTSTRAP_ADMIN_PASSWORD: z
      .string()
      .optional()
      .transform((v) => (v === undefined || v === '' ? undefined : v)),
    TRUST_PROXY: booleanString(false),
    SYNC_ENABLED: booleanString(true),
    SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(59).default(10),
    MOCK_REVIEW_SECONDS: z.coerce.number().int().min(0).max(86_400).default(20),
    /** usage stats (docs/design/stats.md §5): daily job, UI and manual refresh */
    STATS_ENABLED: booleanString(true),
    /** UTC, 5 fields; default 04:30 UTC daily */
    STATS_CRON: z
      .string()
      .optional()
      .transform((v) => (v === undefined || v.trim() === '' ? '30 4 * * *' : v.trim().replace(/\s+/g, ' ')))
      .refine(isFiveFieldCron, { message: 'STATS_CRON must be a 5-field cron expression, e.g. "30 4 * * *"' }),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  })
  .superRefine((v, ctx) => {
    if (v.NODE_ENV !== 'production') return;
    if (!v.STORE_MODE) {
      ctx.addIssue({ code: 'custom', path: ['STORE_MODE'], message: 'STORE_MODE is required in production' });
    }
    if (!v.BASE_URL) {
      ctx.addIssue({ code: 'custom', path: ['BASE_URL'], message: 'BASE_URL is required in production' });
    }
  })
  .transform((v) => ({
    ...v,
    STORE_MODE: v.STORE_MODE ?? 'mock',
    BASE_URL: trimTrailingSlashes(v.BASE_URL ?? 'http://localhost:3000'),
  }));

export type Env = z.output<typeof envSchema>;

export class EnvError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid environment:\n  - ${issues.join('\n  - ')}`);
    this.name = 'EnvError';
  }
}

/** Pure: validates a source object. Messages name the variable, never its value. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new EnvError(
      result.error.issues.map((i) => {
        const key = i.path.join('.');
        return key && !i.message.includes(key) ? `${key}: ${i.message}` : i.message;
      }),
    );
  }
  return result.data;
}

/** The validated environment of this process (cached on the runtime object). */
export function env(): Env {
  const rt = runtime();
  rt.env ??= parseEnv(process.env);
  return rt.env;
}

export function isHttps(e: Pick<Env, 'BASE_URL'> = env()): boolean {
  return e.BASE_URL.startsWith('https://');
}
