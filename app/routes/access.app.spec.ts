import { RouterContextProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loader } from './access.app.$name.$state.$path';
import { migrate } from '~/lib/.server/db/migrations';
import { authorizeApp } from '~/lib/.server/projects/access';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const STATE = '0123456789abcdef'.repeat(2);
const PATH = 'L3RvZG8_cT0x-A';
const PARAMS = { name: 'todo', state: STATE, path: PATH };
const ERIK = { 'X-Auth-User': 'erik' };

let db: D1Database;

function get(params: Record<string, string> = PARAMS, headers: Record<string, string> = ERIK) {
  const env = { AUTH_USER_HEADER: 'X-Auth-User', AUTH_PROVIDER: 'oidc', USAGE_DB: db, HISTORY_BLOBS: {} as R2Bucket };
  const context = Object.assign(new RouterContextProvider(), { cloudflare: { env } });
  const request = new Request('http://localhost/access/app/x', { headers });

  return loader({ request, context, params } as never);
}

beforeEach(async () => {
  vi.stubEnv('AUTH_PROVIDER', '');
  db = createTestD1();
  await migrate(db);
});

afterEach(() => vi.unstubAllEnvs());

describe('GET /access/app/:name/:state/:path', () => {
  it('signed in -> 302 to the runtime grant path, never cached', async () => {
    const res = await get();
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe(`/runtime/app-grant/todo/${STATE}/${PATH}`);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('no identity -> 401', async () => {
    const res = await get(PARAMS, {});
    expect(res.status).toBe(401);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('disabled user -> 403', async () => {
    await get();
    await db.prepare("UPDATE users SET status = 'disabled'").run();

    const res = await get();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Account disabled' });
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it.each([
    { name: '..' },
    { name: 'ab' },
    { name: 'a'.repeat(41) },
    { name: 'Todo' },
    { state: STATE.slice(1) },
    { state: STATE.toUpperCase() },
    { path: 'a%2Fb' },
    { path: 'a/b' },
    { path: 'a'.repeat(4097) },
  ])('bad parameter %j -> 404', async (bad) => {
    const res = await get({ ...PARAMS, ...bad });
    expect(res.status).toBe(404);
    expect(res.headers.has('Location')).toBe(false);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('first visit creates the user, who may then open apps', async () => {
    expect((await authorizeApp(db, 'oidc', 'erik')).access).toBe('none');
    expect((await get()).status).toBe(302);
    expect((await authorizeApp(db, 'oidc', 'erik')).access).toBe('read');
  });
});
