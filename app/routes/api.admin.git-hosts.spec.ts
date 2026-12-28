import { createStaticHandler } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { action as createAction, loader as listLoader } from './api.admin.git-hosts';
import { action as hostAction } from './api.admin.git-hosts.$id';
import { asRole, createOrgTestEnv } from '~/lib/.server/org/llm-test-kit';

const { queryRoute } = createStaticHandler([
  { path: '/api/admin/git-hosts', loader: listLoader, action: createAction },
  { path: '/api/admin/git-hosts/:id', action: hostAction },
]);

const TOKEN = 'glpat-abcdefgh1234';
const body = { kind: 'gitlab', name: 'GL', baseUrl: 'https://git.corp/', allowUserTokens: true, token: TOKEN };

describe('admin git-hosts api', () => {
  let kit: ReturnType<typeof createOrgTestEnv>;

  const send = (method: string, path: string, payload?: unknown, headers = asRole('admin')) =>
    queryRoute(
      new Request(`http://localhost${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      }),
      { requestContext: kit.context as any },
    ) as Promise<Response>;

  const create = async () => (await (await send('POST', '/api/admin/git-hosts', body)).json()) as any;

  const auditRows = async (action: string) =>
    (await kit.db.prepare('SELECT detail FROM audit_log WHERE action = ?').bind(action).all<{ detail: string }>())
      .results;

  beforeEach(() => {
    kit = createOrgTestEnv();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('developer → 403', async () => {
    expect((await send('GET', '/api/admin/git-hosts', undefined, asRole('developer'))).status).toBe(403);
    expect((await send('POST', '/api/admin/git-hosts', body, asRole('developer'))).status).toBe(403);
  });

  it.each([
    { kind: 'github' },
    { baseUrl: 'ftp://x' },
    { baseUrl: 'https://u:p@x' },
    { baseUrl: 'https://x/?a=1' },
    { baseUrl: 'https://x/?' },
    { baseUrl: 'https://x/#' },
  ])('POST rejects %j → 400', async (bad) => {
    expect((await send('POST', '/api/admin/git-hosts', { ...body, ...bad })).status).toBe(400);
  });

  it('POST → 201 without token or ciphertext; list too; one audit row without the token', async () => {
    const res = await send('POST', '/api/admin/git-hosts', body);
    const text = await res.text();

    expect(res.status).toBe(201);
    expect(text).not.toMatch(/glpat|ciphertext/);
    expect(JSON.parse(text)).toMatchObject({ baseUrl: 'https://git.corp', tokenLast4: '1234' });

    const list = await (await send('GET', '/api/admin/git-hosts')).text();
    expect(list).not.toMatch(/glpat|ciphertext/);
    expect(JSON.parse(list).hosts).toHaveLength(1);

    const rows = await auditRows('git_host.created');
    expect(rows).toHaveLength(1);
    expect(rows[0].detail).not.toContain('glpat');
    expect(JSON.parse(rows[0].detail)).toEqual({ name: 'GL', baseUrl: 'https://git.corp', tokenChanged: true });
  });

  it('PUT: baseUrl alone → 400; with a token → 200; audit has no token', async () => {
    const host = await create();
    const path = `/api/admin/git-hosts/${host.id}`;

    expect((await send('PUT', path, { baseUrl: 'https://other.corp' })).status).toBe(400);
    expect((await send('PUT', path, { name: 'Renamed' })).status).toBe(200);

    const res = await send('PUT', path, { baseUrl: 'https://other.corp', token: 'glpat-zzzzzzzz9999' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ baseUrl: 'https://other.corp', tokenLast4: '9999' });

    const rows = await auditRows('git_host.updated');
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.detail).join()).not.toContain('glpat');
  });

  it('DELETE: 204, then 404; in use → 409', async () => {
    const host = await create();
    const path = `/api/admin/git-hosts/${host.id}`;

    await kit.db
      .prepare(
        "INSERT INTO registered_repos (id, git_host_id, repo_path, base_branch, audience, status) VALUES ('r1', ?, 'a/b', 'main', 'all', 'active')",
      )
      .bind(host.id)
      .run();

    const busy = await send('DELETE', path);
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: 'Host is in use' });

    await kit.db.prepare('DELETE FROM registered_repos').run();
    expect((await send('DELETE', path)).status).toBe(204);
    expect((await send('DELETE', path)).status).toBe(404);
    expect(await auditRows('git_host.deleted')).toHaveLength(1);
  });

  describe('personal tokens do not follow the host', () => {
    const secret = (userId: string, name: string) =>
      kit.db
        .prepare(
          "INSERT INTO user_secrets (user_id, name, ciphertext, iv, key_version, key_fp, last4, updated_at) VALUES (?, ?, 'c', 'i', 1, 'fp', '1234', 'now')",
        )
        .bind(userId, name)
        .run();
    const names = async () =>
      (await kit.db.prepare('SELECT user_id, name FROM user_secrets ORDER BY user_id').all<any>()).results.map(
        (r) => `${r.user_id}:${r.name}`,
      );

    it('a new baseUrl removes every user token for the host; a rename keeps them', async () => {
      const host = await create();
      const path = `/api/admin/git-hosts/${host.id}`;
      await secret('u1', `git.${host.id}`);
      await secret('u2', `git.${host.id}`);
      await secret('u1', 'OPENAI_API_KEY');

      expect((await send('PUT', path, { name: 'Renamed' })).status).toBe(200);
      expect(await names()).toHaveLength(3);

      expect((await send('PUT', path, { baseUrl: 'https://other.corp', token: 'glpat-zzzzzzzz9999' })).status).toBe(
        200,
      );
      expect(await names()).toEqual(['u1:OPENAI_API_KEY']);
    });

    it('DELETE removes every user token for the host', async () => {
      const host = await create();
      await secret('u1', `git.${host.id}`);
      expect((await send('DELETE', `/api/admin/git-hosts/${host.id}`)).status).toBe(204);
      expect(await names()).toEqual([]);
    });
  });

  it.each(['glpat abc123', 'glpat-tökén123', 'glpat-\u2028x'])(
    'a token %j that is not printable ASCII → 400',
    async (token) => {
      expect((await send('POST', '/api/admin/git-hosts', { ...body, token })).status).toBe(400);

      const host = await create();
      expect((await send('PUT', `/api/admin/git-hosts/${host.id}`, { token })).status).toBe(400);
    },
  );

  it('test action reports the host error code', async () => {
    const host = await create();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 401 })));

    const res = await send('POST', `/api/admin/git-hosts/${host.id}`, { action: 'test' });
    expect(await res.json()).toEqual({ ok: false, code: 'auth' });
  });

  it('test action counts namespaces', async () => {
    const host = await create();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => Response.json([{ full_path: 'g', name: 'g', kind: 'group' }])),
    );

    // A number: what `testMessage` on the page reads (the same namespace from both host lists counts once).
    expect(await (await send('POST', `/api/admin/git-hosts/${host.id}`, { action: 'test' })).json()).toEqual({
      ok: true,
      namespaces: 1,
    });
  });
});
