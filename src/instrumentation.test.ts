import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const boot = vi.fn(async () => {});
vi.mock('./lib/boot', () => ({ boot }));

import { register } from './instrumentation';

const original = { ...process.env };
const host = globalThis as { __smBooted?: boolean };

beforeEach(() => {
  boot.mockReset();
  boot.mockResolvedValue(undefined);
  delete host.__smBooted;
  process.env.NEXT_RUNTIME = 'nodejs';
  delete process.env.NEXT_PHASE;
});

afterEach(() => {
  process.env = { ...original };
  delete host.__smBooted;
});

describe('register', () => {
  it('boots once in the nodejs runtime', async () => {
    await register();
    expect(boot).toHaveBeenCalledTimes(1);
  });

  it('does nothing in the edge runtime', async () => {
    process.env.NEXT_RUNTIME = 'edge';
    await register();
    expect(boot).not.toHaveBeenCalled();
  });

  it('does nothing during next build', async () => {
    process.env.NEXT_PHASE = 'phase-production-build';
    await register();
    expect(boot).not.toHaveBeenCalled();
  });

  it('boots only once per process (globalThis guard)', async () => {
    await register();
    await register();
    expect(boot).toHaveBeenCalledTimes(1);
  });

  it('propagates a boot failure and allows a retry', async () => {
    boot.mockRejectedValueOnce(new Error('migration failed'));
    await expect(register()).rejects.toThrow('migration failed');
    await register();
    expect(boot).toHaveBeenCalledTimes(2);
  });
});
