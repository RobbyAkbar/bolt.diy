import { createStaticHandler } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loader as listLoader } from './api.git.hosts';
import { action as tokenAction } from './api.git.hosts.$id.token';
import { migrate } from '~/lib/.server/db/migrations';
import { createGitHost } from '~/lib/.server/git/store';
import { asRole, createOrgTestEnv, TEST_MASTER_KEY } from '~/lib/.server/org/llm-test-kit';
import { loadMasterKey } from '~/lib/.server/settings/crypto';

const { queryRoute } = createStaticHandler([
  { path: '/api/git/hosts', loader: listLoader },
  { path: '/api/git/hosts/:id/token', action: tokenAction },
]);

const TOKEN = 'glpat-personal12345';

describe('personal git token api', () => {
  let kit: ReturnType<typeof createOrgTestEnv>;

  const send = (method: string, path: string, payload?: unknown, headers = asRole('developer')) =>
    queryRoute(
      new Request(`http://localhost${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      }),
      { requestContext: kit.context as any },
    ) as Promise<Response>;

  const makeHost = async (allowUserTokens = true) => {
    const mk = (await loadMasterKey({ cloudflare: { env: { SECRETS_ENCRYPTION_KEY: TEST_MASTER_KEY } } }))!;

    return createGitHost(kit.db, mk, {
      kind: 'gitlab',
      name: 'GL',
      baseUrl: 'https://git.corp',
      allowUserTokens,
      defaultNamespace: null,
      token: 'svc-token-000000',
    });
  };

  beforeEach(async () => {
    kit = createOrgTestEnv();
    await migrate(kit.db);
    await kit.db.prepare("INSERT INTO role_mappings (grp, role) VALUES ('devs', 'developer')").run();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('business → 403 on all three', async () => {
    const h = await makeHost();
    const path = `/api/git/hosts/${h.id}/token`;
    const biz = asRole('business');

    expect((await send('GET', '/api/git/hosts', undefined, biz)).status).toBe(403);
    expect((await send('PUT', path, { token: TOKEN }, biz)).status).toBe(403);
    expect((await send('DELETE', path, undefined, biz)).status).toBe(403);
  });

  it('PUT on a host that disallows user tokens → 403; unknown host → 404; no master key → 503', async () => {
    const h = await makeHost(false);

    expect((await send('PUT', `/api/git/hosts/${h.id}/token`, { token: TOKEN })).status).toBe(403);
    expect((await send('PUT', '/api/git/hosts/nope/token', { token: TOKEN })).status).toBe(404);

    const ok = await makeHost();
    kit.env.SECRETS_ENCRYPTION_KEY = '';
    expect((await send('PUT', `/api/git/hosts/${ok.id}/token`, { token: TOKEN })).status).toBe(503);
  });

  it('PUT with a token that is not printable ASCII → 400', async () => {
    const h = await makeHost();

    for (const token of ['glpat abc123', 'glpat-tökén123']) {
      expect((await send('PUT', `/api/git/hosts/${h.id}/token`, { token })).status).toBe(400);
    }
  });

  it('PUT then GET shows hasUserToken without the token; DELETE clears it; audit rows have no token', async () => {
    const h = await makeHost();
    const path = `/api/git/hosts/${h.id}/token`;

    expect((await send('PUT', path, { token: TOKEN })).status).toBe(204);

    const res = await send('GET', '/api/git/hosts');
    const text = await res.text();
    expect(text).not.toContain(TOKEN);
    expect(text).not.toMatch(/svc-token|ciphertext/);
    expect(JSON.parse(text)).toEqual([
      {
        id: h.id,
        name: 'GL',
        kind: 'gitlab',
        baseUrl: 'https://git.corp',
        allowUserTokens: true,
        hasUserToken: true,
        userTokenLast4: '2345',
        userTokenRefused: false,
      },
    ]);

    // A refusal noted by a send shows until a new token is saved.
    await kit.db.prepare("UPDATE user_secrets SET refused_at = '2026-12-28T00:00:00.000Z'").run();
    expect(((await (await send('GET', '/api/git/hosts')).json()) as any)[0].userTokenRefused).toBe(true);
    expect((await send('PUT', path, { token: TOKEN })).status).toBe(204);
    expect(((await (await send('GET', '/api/git/hosts')).json()) as any)[0].userTokenRefused).toBe(false);

    expect((await send('DELETE', path)).status).toBe(204);
    expect(((await (await send('GET', '/api/git/hosts')).json()) as any)[0]).toMatchObject({
      hasUserToken: false,
      userTokenLast4: null,
    });

    const rows = (
      await kit.db
        .prepare("SELECT action, detail FROM audit_log WHERE action LIKE 'git_token.%' ORDER BY id")
        .all<any>()
    ).results;
    expect(rows.map((r: any) => r.action)).toEqual(['git_token.saved', 'git_token.saved', 'git_token.removed']);
    expect(rows.every((r: any) => r.detail === JSON.stringify({ hostId: h.id }))).toBe(true);
  });
});
