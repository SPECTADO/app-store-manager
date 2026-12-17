import { describe, expect, it } from 'vitest';
import { resetRuntime } from '@/lib/runtime';
import { EnvError, env, parseEnv, parseMasterKey, trimTrailingSlashes } from './env';

const KEY_HEX = 'ab'.repeat(32);
const base = { STORE_MANAGER_MASTER_KEY: KEY_HEX };

function issues(source: Record<string, string | undefined>): string {
  try {
    parseEnv(source);
  } catch (e) {
    expect(e).toBeInstanceOf(EnvError);
    return (e as EnvError).message;
  }
  throw new Error('expected parseEnv to throw');
}

describe('env', () => {
  it('requires the master key and never echoes values', () => {
    expect(issues({})).toContain('STORE_MANAGER_MASTER_KEY');
    const msg = issues({ STORE_MANAGER_MASTER_KEY: 'not-a-valid-key!!' });
    expect(msg).toContain('STORE_MANAGER_MASTER_KEY');
    expect(msg).not.toContain('not-a-valid-key');
  });

  it('applies defaults outside production', () => {
    const e = parseEnv(base);
    expect(e.STORE_MODE).toBe('mock');
    expect(e.DATABASE_PATH).toBe('./data/store-manager.db');
    expect(e.BASE_URL).toBe('http://localhost:3000');
    expect(e.SYNC_ENABLED).toBe(true);
    expect(e.SYNC_INTERVAL_MINUTES).toBe(10);
    expect(e.TRUST_PROXY).toBe(false);
    expect(e.MOCK_REVIEW_SECONDS).toBe(20);
    expect(e.LOG_LEVEL).toBe('info');
    expect(e.STATS_ENABLED).toBe(true);
    expect(e.STATS_CRON).toBe('30 4 * * *');
    expect(e.BOOTSTRAP_ADMIN_EMAIL).toBeUndefined();
    expect(e.STORE_MANAGER_MASTER_KEY).toEqual(Buffer.from(KEY_HEX, 'hex'));
  });

  it('requires STORE_MODE and BASE_URL in production', () => {
    const msg = issues({ ...base, NODE_ENV: 'production' });
    expect(msg).toContain('STORE_MODE is required in production');
    expect(msg).toContain('BASE_URL is required in production');
    const ok = parseEnv({ ...base, NODE_ENV: 'production', STORE_MODE: 'live', BASE_URL: 'https://sm.acme.example/' });
    expect(ok.STORE_MODE).toBe('live');
    expect(ok.BASE_URL).toBe('https://sm.acme.example');
  });

  it('parses booleans and numbers, rejects bad values', () => {
    const e = parseEnv({ ...base, SYNC_ENABLED: 'false', TRUST_PROXY: '1', SYNC_INTERVAL_MINUTES: '5', MOCK_REVIEW_SECONDS: '1' });
    expect(e.SYNC_ENABLED).toBe(false);
    expect(e.TRUST_PROXY).toBe(true);
    expect(e.SYNC_INTERVAL_MINUTES).toBe(5);
    expect(e.MOCK_REVIEW_SECONDS).toBe(1);
    expect(issues({ ...base, SYNC_INTERVAL_MINUTES: '0' })).toContain('SYNC_INTERVAL_MINUTES');
    expect(issues({ ...base, STORE_MODE: 'prod' })).toContain('STORE_MODE');
    expect(issues({ ...base, TRUST_PROXY: 'maybe' })).toContain('TRUST_PROXY');
    expect(issues({ ...base, BASE_URL: 'ftp://x' })).toContain('BASE_URL');
  });

  it('parses the usage-stats switches and checks STATS_CRON has 5 fields', () => {
    const e = parseEnv({ ...base, STATS_ENABLED: 'false', STATS_CRON: ' 0  5 * * 1-5 ' });
    expect(e.STATS_ENABLED).toBe(false);
    expect(e.STATS_CRON).toBe('0 5 * * 1-5');
    expect(parseEnv({ ...base, STATS_CRON: '' }).STATS_CRON).toBe('30 4 * * *');
    expect(parseEnv({ ...base, STATS_CRON: '*/15 * * * MON' }).STATS_CRON).toBe('*/15 * * * MON');
    expect(issues({ ...base, STATS_CRON: '0 30 4 * * *' })).toContain('STATS_CRON must be a 5-field cron expression');
    expect(issues({ ...base, STATS_CRON: '30 4 * *' })).toContain('STATS_CRON');
    expect(issues({ ...base, STATS_CRON: '30 4 * * $(x)' })).toContain('STATS_CRON');
    expect(issues({ ...base, STATS_ENABLED: 'sometimes' })).toContain('STATS_ENABLED');
  });

  it('parses the master key as hex, base64 or base64url and rejects wrong lengths', () => {
    const bytes = Buffer.alloc(32, 0xfb);
    expect(parseMasterKey(bytes.toString('hex'))).toEqual(bytes);
    expect(parseMasterKey(bytes.toString('base64'))).toEqual(bytes);
    expect(parseMasterKey(bytes.toString('base64url'))).toEqual(bytes);
    expect(() => parseMasterKey(Buffer.alloc(16).toString('hex'))).toThrow(/32 bytes/);
    expect(() => parseMasterKey(Buffer.alloc(31).toString('base64'))).toThrow(/32 bytes/);
  });

  it('env() is cached on the runtime and re-read after resetRuntime', () => {
    const first = env();
    expect(env()).toBe(first);
    resetRuntime();
    expect(env()).not.toBe(first);
    expect(env().STORE_MODE).toBe('mock');
  });
});

describe('trimTrailingSlashes', () => {
  it('matches the old /\\/+$/ replace on representative inputs', () => {
    const inputs = ['', '/', '///', 'https://a.example', 'https://a.example/', 'https://a.example///', 'https://a.example/x/y//', '/a/b', 'a//b', `${'/'.repeat(5000)}x`];
    for (const s of inputs) expect(trimTrailingSlashes(s)).toBe(s.replace(/\/+$/, '')); // NOSONAR S8786 — reference oracle in a test
  });
});
