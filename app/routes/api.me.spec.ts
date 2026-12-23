import { createStaticHandler, RouterContextProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loader } from './api.me';
import { migrate } from '~/lib/.server/db/migrations';
import { createGitHost } from '~/lib/.server/git/store';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const { queryRoute } = createStaticHandler([{ path: '/api/me', loader }]);

let db: D1Database;

const SERVER = () => ({ AUTH_USER_HEADER: 'X-Auth-User', USAGE_DB: db, HISTORY_BLOBS: {} as R2Bucket });

function get(env: Record<string, unknown>, headers: Record<string, string> = {}) {
  const request = new Request('http://localhost/api/me', { headers });
  const requestContext = Object.assign(new RouterContextProvider(), { cloudflare: { env } });

  return queryRoute(request, { requestContext }) as Promise<Response>;
}

const ERIK = { 'X-Auth-User': 'erik', 'X-Auth-Name': 'Erik S', 'X-Auth-Email': 'erik@corp.example' };

beforeEach(async () => {
  vi.stubEnv('AUTH_PROVIDER', '');
  vi.stubEnv('RAKIT_RUNTIME_MODE', '');
  vi.stubEnv('AUTH_LOGOUT_URL', '');
  db = createTestD1();
  await migrate(db);
});

afterEach(() => vi.unstubAllEnvs());

describe('GET /api/me', () => {
  it('not server mode -> 200 { userId: null }', async () => {
    const res = await get({});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: null });
  });

  it('server mode -> full profile, never cached', async () => {
    const res = await get(
      { ...SERVER(), AUTH_PROVIDER: 'oidc', RAKIT_RUNTIME_MODE: 'remote-only', AUTH_LOGOUT_URL: '/oauth2/sign_out' },
      ERIK,
    );
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({
      userId: expect.any(String),
      name: 'Erik S',
      email: 'erik@corp.example',
      role: 'business',
      runtimeMode: 'remote-only',
      features: { projects: true, orgModels: false, companyGit: false },
      logoutUrl: '/oauth2/sign_out',
    });
  });

  it('features.companyGit turns true once a git host exists', async () => {
    const env = { ...SERVER(), AUTH_PROVIDER: 'oidc' };
    const flag = async () => ((await (await get(env, ERIK)).json()) as any).features.companyGit;

    expect(await flag()).toBe(false);

    const mk = (await loadMasterKey({
      cloudflare: { env: { SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') } },
    }))!;
    await createGitHost(db, mk, {
      kind: 'gitlab',
      name: 'corp',
      baseUrl: 'https://git.corp.example',
      allowUserTokens: false,
      defaultNamespace: null,
      token: 'glpat-abcdefgh1234',
    });

    expect(await flag()).toBe(true);
  });

  it('without AUTH_PROVIDER=oidc the profile headers are ignored', async () => {
    const body: any = await (await get(SERVER(), ERIK)).json();
    expect(body).toMatchObject({ name: 'erik', email: null });
  });

  it('empty RAKIT_RUNTIME_MODE -> runtimeMode hybrid, logoutUrl null', async () => {
    const body: any = await (await get({ ...SERVER(), RAKIT_RUNTIME_MODE: '' }, ERIK)).json();
    expect(body.runtimeMode).toBe('hybrid');
    expect(body.logoutUrl).toBeNull();
  });

  it.each([
    ['bogus', 'remote-only'],
    ['remote_only', 'remote-only'],
    ['remote', 'remote-only'],
    [' Hybrid ', 'hybrid'],
    ['  ', 'hybrid'],
  ])('RAKIT_RUNTIME_MODE %j -> %s (any value but hybrid/empty locks the edition)', async (value, expected) => {
    const body: any = await (await get({ ...SERVER(), RAKIT_RUNTIME_MODE: value }, ERIK)).json();
    expect(body.runtimeMode).toBe(expected);
  });

  it.each([
    ['/oauth2/sign_out', '/oauth2/sign_out'],
    ['https://idp.example/logout', 'https://idp.example/logout'],
    ['//evil.example/x', null],
    ['javascript:alert(1)', null],
    ['data:text/html,x', null],
    ['relative/path', null],
  ])('AUTH_LOGOUT_URL %s -> %s', async (value, expected) => {
    const body: any = await (await get({ ...SERVER(), AUTH_LOGOUT_URL: value }, ERIK)).json();
    expect(body.logoutUrl).toBe(expected);
  });

  it('disabled account -> 403', async () => {
    const first: any = await (await get(SERVER(), ERIK)).json();
    await db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").bind(first.userId).run();

    const res = await get(SERVER(), ERIK);
    expect(res.status).toBe(403);
  });
});
