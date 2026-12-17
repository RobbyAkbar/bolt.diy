import { createStaticHandler, RouterContextProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { action, loader } from './api.admin.rules';
import { requireUser } from '~/lib/.server/org/auth';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const { queryRoute } = createStaticHandler([{ path: '/api/admin/rules', loader, action }]);

let db: D1Database;
let env: Record<string, unknown>;

async function call(method: string, body?: unknown, user: string | null = 'robby') {
  const request = new Request('http://localhost/api/admin/rules', {
    method,
    headers: { 'Content-Type': 'application/json', ...(user ? { 'X-Auth-User': user } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const requestContext = Object.assign(new RouterContextProvider(), { cloudflare: { env } });

  return (await queryRoute(request, { requestContext })) as Response;
}

const get = (user?: string | null) => call('GET', undefined, user);
const put = (body: unknown, user?: string | null) => call('PUT', body, user);

const lastAudit = (action: string) =>
  db
    .prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY id DESC LIMIT 1')
    .bind(action)
    .first<{ detail: string }>() as Promise<any>;

beforeEach(async () => {
  vi.stubEnv('AUTH_PROVIDER', '');
  db = createTestD1();
  env = { AUTH_USER_HEADER: 'X-Auth-User', ADMIN_USERS: 'robby', USAGE_DB: db, HISTORY_BLOBS: {} as R2Bucket };

  // provision a non-admin user
  await requireUser(new Request('http://x/', { headers: { 'X-Auth-User': 'erik' } }), { cloudflare: { env } } as any);
});

afterEach(() => vi.unstubAllEnvs());

describe('/api/admin/rules', () => {
  it('admin saves rules and the starter switch; GET returns them; audit holds the size only', async () => {
    expect((await put({ rules: 'Pakai bahasa Indonesia.', publicStarters: true })).status).toBe(200);
    expect(await (await get()).json()).toEqual({ rules: 'Pakai bahasa Indonesia.', publicStarters: true });

    const row = await lastAudit('rules.changed');
    expect(JSON.parse(row.detail)).toEqual({ bytes: 23, publicStarters: true });
  });

  it('defaults to no rules and hidden public starters', async () => {
    expect(await (await get()).json()).toEqual({ rules: '', publicStarters: false });
  });

  it('rejects 8193 bytes, counting UTF-8 bytes', async () => {
    const tooBig = await put({ rules: 'a'.repeat(8193), publicStarters: false });
    expect(tooBig.status).toBe(400);
    expect(await tooBig.json()).toEqual({ error: 'Company rules exceed 8 KB' });
    expect((await put({ rules: 'é'.repeat(4097), publicStarters: false })).status).toBe(400);
    expect((await put({ rules: 'é'.repeat(4096), publicStarters: false })).status).toBe(200);
  });

  it('rejects extra fields and non-admins', async () => {
    const bad = await put({ rules: '', publicStarters: false, extra: 1 });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'Invalid rules settings' });
    expect((await put({ rules: '', publicStarters: false }, 'erik')).status).toBe(403);
    expect((await get('erik')).status).toBe(403);
  });
});
