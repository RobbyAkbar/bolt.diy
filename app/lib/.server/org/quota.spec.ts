import { beforeEach, describe, expect, it } from 'vitest';
import { putQuota } from './llm-store';
import { checkQuota } from './quota';
import { recordUsage } from '~/lib/.server/usage/store';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const now = new Date('2026-12-15T10:00:00.000Z');
const u = { userId: 'u1', role: 'business' as const };

let db: D1Database;

const use = (userId: string, total: number, ts = now.toISOString(), keySource: 'server' | 'user' = 'server') =>
  recordUsage(db, {
    ts,
    user: userId,
    userId,
    endpoint: 'chat',
    provider: 'Anthropic',
    model: 'claude',
    keySource,
    tokens: { totalTokens: total },
  });

describe('checkQuota', () => {
  beforeEach(() => {
    db = createTestD1();
  });

  it('rejects exactly at the limit', async () => {
    await putQuota(db, { scope: 'user', scopeId: 'u1', tokenLimit: 1000 });
    await use('u1', 999);
    expect(await checkQuota(db, u, now)).toEqual({ ok: true });
    await use('u1', 1);
    expect(await checkQuota(db, u, now)).toEqual({ ok: false, scope: 'user', limit: 1000, used: 1000 });
  });

  it('a user row overrides the role row; the role row applies when there is none', async () => {
    await putQuota(db, { scope: 'role', scopeId: 'business', tokenLimit: 100 });
    await use('u1', 500);
    await use('u2', 500);
    await putQuota(db, { scope: 'user', scopeId: 'u1', tokenLimit: 1000 });
    expect(await checkQuota(db, u, now)).toEqual({ ok: true });
    expect(await checkQuota(db, { userId: 'u2', role: 'business' }, now)).toEqual({
      ok: false,
      scope: 'role',
      limit: 100,
      used: 500,
    });
  });

  it('the global row caps everyone together', async () => {
    await putQuota(db, { scope: 'global', scopeId: '*', tokenLimit: 1000 });
    await use('u1', 600);
    await use('u2', 400);
    expect(await checkQuota(db, { userId: 'u3', role: 'business' }, now)).toEqual({
      ok: false,
      scope: 'global',
      limit: 1000,
      used: 1000,
    });
  });

  it('limit 0 blocks; no row means unlimited', async () => {
    await use('u1', 1e9);
    expect(await checkQuota(db, u, now)).toEqual({ ok: true });
    await putQuota(db, { scope: 'user', scopeId: 'u3', tokenLimit: 0 });
    expect(await checkQuota(db, { userId: 'u3', role: 'business' }, now)).toEqual({
      ok: false,
      scope: 'user',
      limit: 0,
      used: 0,
    });
  });

  it('counts only the current UTC month and only server-key tokens', async () => {
    await putQuota(db, { scope: 'user', scopeId: 'u1', tokenLimit: 100 });
    await use('u1', 500, '2026-11-30T23:59:59.999Z');
    await use('u1', 500, '2026-12-02T00:00:00.000Z', 'user');
    expect(await checkQuota(db, u, new Date('2026-12-03T00:00:00.000Z'))).toEqual({ ok: true });
  });
});
