import { createStaticHandler, RouterContextProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loader } from './api.mcp-check';
import { migrate } from '~/lib/.server/db/migrations';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

vi.mock('~/lib/services/mcpService', () => ({
  MCPService: {
    getInstance: () => ({
      checkServersAvailabilities: async () => ({
        remote: {
          status: 'available',
          client: { secretClient: true },
          tools: { search: {} },
          config: {
            type: 'streamable-http',
            url: 'https://mcp.example/x?key=SECRET-KEY',
            headers: { Authorization: 'Bearer SECRET-TOKEN' },
          },
        },
        local: {
          status: 'unavailable',
          error: 'boom',
          tools: {},
          config: { type: 'stdio', command: 'npx', args: ['srv'], env: { API_KEY: 'SECRET-ENV' } },
        },
      }),
    }),
  },
}));

const { queryRoute } = createStaticHandler([{ path: '/api/mcp-check', loader }]);

async function get(env: Record<string, unknown>, user?: string, headers: Record<string, string> = {}) {
  const request = new Request('http://localhost/api/mcp-check', {
    headers: { ...(user ? { 'X-Auth-User': user } : {}), ...headers },
  });

  const requestContext = Object.assign(new RouterContextProvider(), { cloudflare: { env } });
  const res = (await queryRoute(request, { requestContext })) as Response;

  return { text: await res.clone().text(), json: await res.json<any>() };
}

const ON = { AUTH_USER_HEADER: 'X-Auth-User', ADMIN_USERS: 'robby' };

describe('/api/mcp-check', () => {
  beforeEach(() => vi.stubEnv('AUTH_PROVIDER', '')); // readEnv falls back to process.env
  afterEach(() => vi.unstubAllEnvs());

  it('server mode, non-admin → redacted entries', async () => {
    const { text, json } = await get(ON, 'erik');

    for (const secret of ['SECRET-TOKEN', 'SECRET-KEY', 'SECRET-ENV']) {
      expect(text).not.toContain(secret);
    }

    for (const key of ['"url"', '"command"', '"args"', '"headers"', '"env"', '"client"']) {
      expect(text).not.toContain(key);
    }

    expect(json.remote).toEqual({ status: 'available', tools: { search: {} }, config: { type: 'streamable-http' } });
    expect(json.local).toEqual({ status: 'unavailable', error: 'boom', tools: {}, config: { type: 'stdio' } });
  });

  it('server mode, admin → full config', async () => {
    const { text, json } = await get(ON, 'robby');
    expect(text).toContain('SECRET-TOKEN');
    expect(json.local.config.env.API_KEY).toBe('SECRET-ENV');
  });

  it('no AUTH_USER_HEADER → full config', async () => {
    const { text, json } = await get({});
    expect(text).toContain('SECRET-KEY');
    expect(json.remote.config.headers.Authorization).toBe('Bearer SECRET-TOKEN');
  });

  it('server mode with D1/R2: admin through a group mapping gets the full config; others stay redacted', async () => {
    const db = createTestD1();
    await migrate(db);
    await db.prepare("INSERT INTO role_mappings VALUES ('it-admins', 'admin')").run();

    const env = { AUTH_USER_HEADER: 'X-Auth-User', AUTH_PROVIDER: 'oidc', USAGE_DB: db, HISTORY_BLOBS: {} };
    expect((await get(env, 'sari', { 'X-Auth-Groups': 'it-admins' })).text).toContain('SECRET-TOKEN');
    expect((await get(env, 'erik')).text).not.toContain('SECRET-TOKEN');
  });
});
