import { describe, expect, it } from 'vitest';
import { createTestR2 } from './test-r2';
import { requireHistoryUser, resolveUserId } from './users';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const ctx = (env: Record<string, unknown>) => ({ cloudflare: { env } }) as any;
const req = (headers: Record<string, string> = {}) => new Request('http://x/', { headers });

describe('resolveUserId', () => {
  it('returns the same id for the same identity', async () => {
    const db = createTestD1();
    expect(await resolveUserId(db, 'basic', 'ann')).toBe(await resolveUserId(db, 'basic', 'ann'));
  });

  it('different subjects get different ids', async () => {
    const db = createTestD1();
    expect(await resolveUserId(db, 'basic', 'ann')).not.toBe(await resolveUserId(db, 'basic', 'bob'));
  });

  it("the same subject under 'google' gets a different id than under 'basic'", async () => {
    const db = createTestD1();
    expect(await resolveUserId(db, 'basic', 'ann')).not.toBe(await resolveUserId(db, 'google', 'ann'));
  });

  it('is stable under concurrent first calls', async () => {
    const db = createTestD1();
    const ids = await Promise.all([1, 2, 3].map(() => resolveUserId(db, 'basic', 'ann')));
    expect(new Set(ids).size).toBe(1);
  });
});

describe('requireHistoryUser', () => {
  const bindings = () => ({ USAGE_DB: createTestD1(), HISTORY_BLOBS: createTestR2() });

  it('returns a 404 Response when AUTH_USER_HEADER is unset', async () => {
    const res = (await requireHistoryUser(req(), ctx(bindings()))) as Response;
    expect(res.status).toBe(404);
  });

  it('returns 404 when a binding is missing', async () => {
    const res = (await requireHistoryUser(req(), ctx({ AUTH_USER_HEADER: 'X-Auth-User' }))) as Response;
    expect(res.status).toBe(404);
  });

  it('401 when configured and header missing', async () => {
    const res = (await requireHistoryUser(req(), ctx({ AUTH_USER_HEADER: 'X-Auth-User', ...bindings() }))) as Response;
    expect(res.status).toBe(401);
  });

  it('HistoryEnv with a userId when header present', async () => {
    const env = { AUTH_USER_HEADER: 'X-Auth-User', ...bindings() };
    const out = await requireHistoryUser(req({ 'X-Auth-User': 'ann' }), ctx(env));
    expect(out).toMatchObject({ userId: expect.any(String), db: env.USAGE_DB, blobs: env.HISTORY_BLOBS });
  });
});
