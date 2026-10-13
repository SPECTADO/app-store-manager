import { describe, expect, it } from 'vitest';
import { runtime } from '@/lib/runtime';
import { createTestDb } from '@/test/db';
import { GET } from './route';

describe('GET /api/health', () => {
  it('answers 200 {ok:true} when the database answers', async () => {
    createTestDb();
    const res = GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('answers 503 when the database does not', async () => {
    const db = createTestDb();
    db.$client.close();
    const res = GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false });
  });

  it('does not depend on the scheduler (disabled, never run, or stuck running)', async () => {
    createTestDb();
    expect(runtime().scheduler.enabled).toBe(false);
    expect(GET().status).toBe(200);
    runtime().scheduler.running = true;
    runtime().scheduler.lastCounts = { ok: 0, error: 9, deferred: 0 };
    expect(GET().status).toBe(200);
  });
});
