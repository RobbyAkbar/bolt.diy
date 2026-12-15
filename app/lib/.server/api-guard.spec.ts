import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { guardApi, guardApiRequest, guardApiUser, normalizeApiPath } from './api-guard';
import { migrate } from '~/lib/.server/db/migrations';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const ON = { AUTH_USER_HEADER: 'X-Auth-User', ADMIN_USERS: 'robby' };

const req = (path: string, init: RequestInit & { user?: string; origin?: string } = {}) => {
  const headers = new Headers(init.headers);

  if (init.user !== undefined) {
    headers.set('X-Auth-User', init.user);
  }

  if (init.origin) {
    headers.set('Origin', init.origin);
  }

  return new Request(`http://app-prod:5173${path}`, { ...init, headers });
};

const status = (r: Response | null) => r?.status ?? null;

beforeEach(() => vi.stubEnv('AUTH_PROVIDER', '')); // readEnv falls back to process.env
afterEach(() => vi.unstubAllEnvs());

describe('guardApiRequest', () => {
  it('feature off → always null', () => {
    expect(guardApiRequest(req('/api/mcp-update-config', { method: 'POST' }), {})).toBeNull();
  });
  it('not /api → null even without identity', () => {
    expect(guardApiRequest(req('/chat/1'), ON)).toBeNull();
    expect(guardApiRequest(req('/apix'), ON)).toBeNull();
  });
  it('/api/health → null without identity', () => {
    expect(guardApiRequest(req('/api/health'), ON)).toBeNull();
  });
  it.each([undefined, '', '   '])('without identity (%j) → 401', (user) => {
    expect(status(guardApiRequest(req('/api/models', { user }), ON))).toBe(401);
  });
  it('with identity → null', () => {
    expect(guardApiRequest(req('/api/models', { user: 'erik' }), ON)).toBeNull();
  });
  it('OPTIONS is subject to the identity and admin rules, exempt only from the Origin rule', () => {
    expect(status(guardApiRequest(req('/api/models', { method: 'OPTIONS' }), ON))).toBe(401);
    expect(status(guardApiRequest(req('/api/system/diagnostics', { method: 'OPTIONS', user: 'erik' }), ON))).toBe(403);
    expect(guardApiRequest(req('/api/system/diagnostics', { method: 'OPTIONS', user: 'robby' }), ON)).toBeNull();
    expect(
      guardApiRequest(req('/api/chat', { method: 'OPTIONS', user: 'erik', origin: 'https://evil.example' }), ON),
    ).toBeNull();
    expect(guardApiRequest(req('/api/health', { method: 'OPTIONS' }), ON)).toBeNull();
  });
  it('POST with Origin "null" → 403', () => {
    expect(status(guardApiRequest(req('/api/enhancer', { method: 'POST', user: 'erik', origin: 'null' }), ON))).toBe(
      403,
    );
  });
  it('POST with foreign Origin → 403; without Origin → null; GET with foreign Origin → null', () => {
    expect(
      status(
        guardApiRequest(req('/api/enhancer', { method: 'POST', user: 'erik', origin: 'https://evil.example' }), ON),
      ),
    ).toBe(403);
    expect(guardApiRequest(req('/api/enhancer', { method: 'POST', user: 'erik' }), ON)).toBeNull();
    expect(guardApiRequest(req('/api/models', { user: 'erik', origin: 'https://evil.example' }), ON)).toBeNull();
  });
  it('POST from the public origin (VITE_PUBLIC_APP_URL) behind the proxy → null', () => {
    vi.stubEnv('VITE_PUBLIC_APP_URL', 'https://rakit.example');
    expect(
      guardApiRequest(req('/api/enhancer', { method: 'POST', user: 'erik', origin: 'https://rakit.example' }), ON),
    ).toBeNull();
  });
  it.each([
    '/api/mcp-update-config',
    '/api/system/diagnostics',
    '/api/git-info',
    '/api/update',
    '/API/System/diagnostics',
    '/api/update/',
    '/api/%75pdate',
  ])('admin path %s: non-admin → 403, admin → null', (path) => {
    expect(status(guardApiRequest(req(path, { user: 'erik' }), ON))).toBe(403);
    expect(guardApiRequest(req(path, { user: 'robby' }), ON)).toBeNull();
  });
  it('/api/updates (not a prefix of an admin path) → null for non-admin', () => {
    expect(guardApiRequest(req('/api/updates', { user: 'erik' }), ON)).toBeNull();
  });
  it('malformed percent-encoding in path → 400', () => {
    expect(status(guardApiRequest(req('/api/%E0%A4%A', { user: 'erik' }), ON))).toBe(400);
  });

  it.each(['/api/update.data', '/api/mcp-update-config.data', '/api/system/_.data', '/api/system/diagnostics.data'])(
    'single-fetch admin path %s: non-admin → 403, admin → null',
    (path) => {
      expect(status(guardApiRequest(req(path, { method: 'POST', user: 'erik' }), ON))).toBe(403);
      expect(guardApiRequest(req(path, { method: 'POST', user: 'robby' }), ON)).toBeNull();
    },
  );
  it('/api/models.data without identity → 401; /api/health.data → null', () => {
    expect(status(guardApiRequest(req('/api/models.data'), ON))).toBe(401);
    expect(guardApiRequest(req('/api/health.data'), ON)).toBeNull();
  });
  it('/API/Update.DATA: the router only strips a lowercase .data, so it is not a single-fetch URL → null', () => {
    expect(guardApiRequest(req('/API/Update.DATA', { user: 'erik' }), ON)).toBeNull();
  });
});

describe('normalizeApiPath', () => {
  it.each([
    ['/api/models', '/api/models'],
    ['/api/update.data', '/api/update'],
    ['/api/system/_.data', '/api/system'],
    ['/api/update/', '/api/update'],
    ['/API/%75pdate', '/api/update'],
  ])('%s → %s', (input, expected) => {
    expect(normalizeApiPath(input)).toBe(expected);
  });
  it('malformed percent-encoding → null', () => {
    expect(normalizeApiPath('/api/%E0%A4%A')).toBeNull();
  });
});

describe('guardApiUser', () => {
  const setup = async () => {
    const db = createTestD1();
    await migrate(db);

    return {
      db,
      ctx: { cloudflare: { env: { ...ON, AUTH_PROVIDER: 'oidc', USAGE_DB: db, HISTORY_BLOBS: {} as R2Bucket } } },
    };
  };

  it('disabled account -> 403 on a route that never calls requireUser itself', async () => {
    const { db, ctx } = await setup();
    expect(await guardApiUser(req('/api/models', { user: 'erik' }), ctx)).toBeNull();
    await db.prepare("UPDATE users SET status = 'disabled'").run();
    expect((await guardApiUser(req('/api/models', { user: 'erik' }), ctx))?.status).toBe(403);
    expect((await guardApiUser(req('/api/models.data', { user: 'erik' }), ctx))?.status).toBe(403);
  });

  it('admin through a group (not in ADMIN_USERS) may use admin paths; developer may not', async () => {
    const { db, ctx } = await setup();
    await migrate(db);
    await db.prepare("INSERT INTO role_mappings VALUES ('it-admins', 'admin'), ('devs', 'developer')").run();

    const post = (user: string, groups?: string) =>
      req('/api/mcp-update-config', { method: 'POST', user, headers: groups ? { 'X-Auth-Groups': groups } : {} });
    expect(await guardApiUser(post('sari', 'it-admins'), ctx)).toBeNull();
    expect((await guardApiUser(post('budi'), ctx))?.status).toBe(403);
    expect((await guardApiUser(post('dev', 'devs'), ctx))?.status).toBe(403);
    expect((await guardApiUser(req('/api/System/Diagnostics.data', { user: 'budi' }), ctx))?.status).toBe(403);
  });

  it('basic provider: a spoofed X-Auth-Groups does not open an admin-only path', async () => {
    const { db, ctx } = await setup();
    await db.prepare("INSERT INTO role_mappings VALUES ('it-admins', 'admin')").run();

    const basic = { cloudflare: { env: { ...ctx.cloudflare.env, AUTH_PROVIDER: undefined } } };

    const post = req('/api/mcp-update-config', {
      method: 'POST',
      user: 'mallory',
      headers: { 'X-Auth-Groups': 'it-admins' },
    });
    expect((await guardApiUser(post, basic))?.status).toBe(403);
  });

  it('exact path /api is guarded like the first stage (disabled -> 403)', async () => {
    const { db, ctx } = await setup();
    await guardApiUser(req('/api/models', { user: 'erik' }), ctx);
    await db.prepare("UPDATE users SET status = 'disabled'").run();
    expect((await guardApiUser(req('/api', { user: 'erik' }), ctx))?.status).toBe(403);
  });

  it('first stage does not refuse a group admin outside ADMIN_USERS when D1/R2 are present', () => {
    const env = { ...ON, USAGE_DB: {}, HISTORY_BLOBS: {} };
    expect(guardApiRequest(req('/api/mcp-update-config', { method: 'POST', user: 'sari' }), env)).toBeNull();
    expect(status(guardApiRequest(req('/api/mcp-update-config', { method: 'POST', user: 'sari' }), ON))).toBe(403);
  });

  it('OPTIONS on an admin-only path as a non-admin -> 403', async () => {
    const { ctx } = await setup();
    expect((await guardApiUser(req('/api/system/diagnostics', { method: 'OPTIONS', user: 'erik' }), ctx))?.status).toBe(
      403,
    );
  });

  it('not server mode, outside /api, /api/health, /api/internal/x -> null without touching the DB', async () => {
    const db = { prepare: vi.fn() } as unknown as D1Database;
    const ctx = { cloudflare: { env: { ...ON, USAGE_DB: db, HISTORY_BLOBS: {} as R2Bucket } } };

    for (const path of ['/chat/1', '/apix', '/api/health', '/api/internal/x', '/api/Internal/x.data']) {
      expect(await guardApiUser(req(path, { user: 'erik' }), ctx)).toBeNull();
    }

    expect(await guardApiUser(req('/api/models', { user: 'erik' }), { cloudflare: { env: ON } })).toBeNull();
    expect(
      await guardApiUser(req('/api/models', { user: 'erik' }), { cloudflare: { env: { ...ON, USAGE_DB: db } } }),
    ).toBeNull();
    expect(db.prepare).not.toHaveBeenCalled();
  });

  it('missing identity -> 401, malformed path -> 400', async () => {
    const { ctx } = await setup();
    expect((await guardApiUser(req('/api/models'), ctx))?.status).toBe(401);
    expect((await guardApiUser(req('/api/%E0%A4%A', { user: 'erik' }), ctx))?.status).toBe(400);
  });
});

describe('/api/internal/*', () => {
  const S = { ...ON, RAKIT_INTERNAL_SECRET: 's'.repeat(32) };
  const ok = { method: 'POST', headers: { 'X-Rakit-Internal': 's'.repeat(32) } };

  it('no identity but right secret -> null; wrong secret or unset -> 404 even with identity and Origin', () => {
    expect(guardApiRequest(req('/api/internal/authorize', ok), S)).toBeNull();
    expect(
      status(
        guardApiRequest(
          req('/api/internal/authorize', {
            method: 'POST',
            user: 'erik',
            origin: 'http://app-prod:5173',
            headers: { 'X-Rakit-Internal': 'x'.repeat(32) },
          }),
          S,
        ),
      ),
    ).toBe(404);
    expect(status(guardApiRequest(req('/api/internal/authorize', { method: 'POST', user: 'erik' }), ON))).toBe(404);
  });
  it('a short secret never matches, and the .data and case variants are guarded too', () => {
    const short = { ...ON, RAKIT_INTERNAL_SECRET: 's'.repeat(31) };
    const h = { method: 'POST', headers: { 'X-Rakit-Internal': 's'.repeat(31) } };
    expect(status(guardApiRequest(req('/api/internal/authorize', h), short))).toBe(404);
    expect(status(guardApiRequest(req('/API/Internal/authorize.data', { method: 'POST', user: 'erik' }), S))).toBe(404);
    expect(guardApiRequest(req('/api/internal/authorize.data', ok), S)).toBeNull();
  });
  it('guardApi lets the right secret through both stages without a user row', async () => {
    const db = createTestD1();
    await migrate(db);

    const env = { ...S, AUTH_PROVIDER: 'oidc', USAGE_DB: db, HISTORY_BLOBS: {} as R2Bucket };

    expect(await guardApi(req('/api/internal/authorize', ok), env, { cloudflare: { env } })).toBeNull();
    expect((await db.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())?.n).toBe(0);
  });
});

describe('guardApi (both stages)', () => {
  const setup = async () => {
    const db = createTestD1();
    await migrate(db);

    const env = { ...ON, AUTH_PROVIDER: 'oidc', USAGE_DB: db, HISTORY_BLOBS: {} as R2Bucket };

    return { db, env, run: (r: Request) => guardApi(r, env, { cloudflare: { env } }) };
  };
  const post = (user: string) =>
    req('/api/mcp-update-config', { method: 'POST', user, origin: 'http://app-prod:5173' });

  it('no identity -> 401', async () => {
    const { run } = await setup();
    expect((await run(req('/api/models')))?.status).toBe(401);
  });
  it('disabled account -> 403', async () => {
    const { db, run } = await setup();
    expect(await run(req('/api/models', { user: 'erik' }))).toBeNull();
    await db.prepare("UPDATE users SET status = 'disabled'").run();
    expect((await run(req('/api/models', { user: 'erik' })))?.status).toBe(403);
  });
  it('admin-only path: non-admin 403, admin null', async () => {
    const { run } = await setup();
    expect((await run(post('erik')))?.status).toBe(403);
    expect(await run(post('robby'))).toBeNull();
  });
  it('/api/admin/* is admin-only in the guard', async () => {
    const { run } = await setup();
    expect((await run(req('/api/admin/anything', { user: 'erik' })))?.status).toBe(403);
    expect(await run(req('/api/admin/anything', { user: 'robby' }))).toBeNull();
  });
  it('outside server mode -> null', async () => {
    expect(await guardApi(req('/api/models'), {}, { cloudflare: { env: {} } })).toBeNull();
  });
});
