import { createStaticHandler } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { action as hostsAction } from './api.admin.git-hosts';
import { action as createAction, loader as listLoader } from './api.admin.templates';
import { action as templateAction } from './api.admin.templates.$id';
import { asRole, createOrgTestEnv } from '~/lib/.server/org/llm-test-kit';
import { claimTemplate, createProject } from '~/lib/.server/projects/store';

const { queryRoute } = createStaticHandler([
  { path: '/api/admin/git-hosts', action: hostsAction },
  { path: '/api/admin/templates', loader: listLoader, action: createAction },
  { path: '/api/admin/templates/:id', action: templateAction },
]);

describe('admin templates api', () => {
  let kit: ReturnType<typeof createOrgTestEnv>;

  const send = (method: string, path: string, payload?: unknown, headers = asRole('admin')) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload);

    return queryRoute(
      new Request(`http://localhost${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(body?.length ?? 0), ...headers },
        body,
      }),
      { requestContext: kit.context as any },
    ) as Promise<Response>;
  };

  const BASE = '/api/admin/templates';
  const answer = async (res: Response) => [res.status, await res.json()] as const;

  const gitInput = async () => {
    const res = await send('POST', '/api/admin/git-hosts', {
      kind: 'gitlab',
      name: 'GL',
      baseUrl: 'https://git.corp',
      allowUserTokens: false,
      token: 'glpat-abcdefgh1234',
    });

    return {
      gitHostId: ((await res.json()) as any).id,
      repoPath: 'corp/web',
      ref: 'main',
      name: 'Web Internal',
    };
  };

  const auditActions = async () =>
    (
      await kit.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'template.%' ORDER BY id").all<any>()
    ).results.map((r) => r.action);

  beforeEach(() => {
    kit = createOrgTestEnv();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('developer → 403 on every method', async () => {
    for (const [method, path] of [
      ['GET', BASE],
      ['POST', BASE],
      ['PATCH', `${BASE}/x`],
      ['POST', `${BASE}/x`],
      ['DELETE', `${BASE}/x`],
    ]) {
      const payload = method === 'GET' ? undefined : {};
      expect((await send(method, path, payload, asRole('developer'))).status).toBe(403);
    }
  });

  it('POST then GET shows the template hidden, with its host; PATCH and DELETE are audited', async () => {
    const input = await gitInput();
    const [status, created] = await answer(await send('POST', BASE, input));

    expect(status).toBe(201);
    expect(created).toEqual({
      ...input,
      id: expect.any(String),
      slug: 'web-internal',
      description: null,
      whenToUse: null,
      stackTags: [],
      icon: null,
      subdir: '',
      audience: 'developer',
      status: 'hidden',
      manifest: null,
      syncedSha: null,
      updatedBy: expect.any(String),
      updatedAt: expect.any(Number),
    });
    expect(await answer(await send('GET', BASE))).toEqual([
      200,
      {
        templates: [created],
        hosts: [{ id: input.gitHostId, name: 'GL' }],
        builtins: [{ slug: 'dotnet-react', name: 'Aplikasi internal .NET + React', installed: false }],
      },
    ]);

    const path = `${BASE}/${(created as any).id}`;
    expect(await answer(await send('PATCH', path, { status: 'active' }))).toEqual([
      409,
      { error: expect.any(String), code: 'not-synced' },
    ]);
    expect(await answer(await send('PATCH', path, { description: 'D', stackTags: ['node'] }))).toMatchObject([
      200,
      { description: 'D', stackTags: ['node'] },
    ]);
    expect(await answer(await send('DELETE', path))).toEqual([200, { ok: true }]);
    expect((await send('DELETE', path)).status).toBe(404);
    expect((await send('PATCH', path, { name: 'x' })).status).toBe(404);
    expect(await auditActions()).toEqual(['template.created', 'template.updated', 'template.deleted']);
  });

  it('built-in: 201 once, then 409 duplicate; sync by op', async () => {
    const [status, created] = await answer(await send('POST', BASE, { builtin: 'dotnet-react' }));

    expect(status).toBe(201);
    expect(created).toMatchObject({ slug: 'dotnet-react', status: 'hidden', syncedSha: 'builtin-2' });
    expect(await answer(await send('POST', BASE, { builtin: 'dotnet-react' }))).toEqual([
      409,
      { error: expect.any(String), code: 'duplicate' },
    ]);
    expect((await send('POST', BASE, { builtin: 'nope' })).status).toBe(404);
    expect(((await (await send('GET', BASE)).json()) as any).builtins).toEqual([
      { slug: 'dotnet-react', name: 'Aplikasi internal .NET + React', installed: true },
    ]);

    const path = `${BASE}/${(created as any).id}`;
    expect(await answer(await send('POST', path, { op: 'sync' }))).toMatchObject([200, { syncedSha: 'builtin-2' }]);
    expect((await send('POST', path, { op: 'other' })).status).toBe(400);
    expect(await answer(await send('POST', `${BASE}/nope`, { op: 'sync' }))).toEqual([
      404,
      { error: expect.any(String), code: 'missing' },
    ]);
  });

  it('a sync error answers its code and detail', async () => {
    const [, created] = await answer(await send('POST', BASE, await gitInput()));

    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('/repository/commits/')) {
        return Response.json({ id: 'b'.repeat(40) });
      }

      return url.includes('/repository/files/') ? new Response('nope') : Response.json({});
    });

    expect(await answer(await send('POST', `${BASE}/${(created as any).id}`, { op: 'sync' }))).toEqual([
      400,
      { error: expect.any(String), code: 'bad-manifest', detail: 'manifest is not valid JSON' },
    ]);
  });

  it('rejects bad input → 400; unknown host → 404; same slug → 409', async () => {
    const input = await gitInput();

    for (const bad of [
      { subdir: '../x' },
      { subdir: 'a/./b' },
      { ref: '-x' },
      { repoPath: 'x' },
      { slug: 'A b' },
      { name: '' },
      { name: 'UI' }, // no slug can be derived from it
      { stackTags: Array(9).fill('a') },
      { status: 'active' },
    ]) {
      expect((await send('POST', BASE, { ...input, ...bad })).status, JSON.stringify(bad)).toBe(400);
    }

    expect((await send('POST', BASE, { ...input, gitHostId: 'nope' })).status).toBe(404);

    const [, created] = await answer(await send('POST', BASE, { ...input, subdir: 'apps/web' }));
    expect(await answer(await send('POST', BASE, input))).toEqual([
      409,
      { error: expect.any(String), code: 'duplicate' },
    ]);

    const path = `${BASE}/${(created as any).id}`;

    for (const bad of [{ subdir: '../x' }, { ref: '-x' }, { repoPath: 'corp/other' }, { status: 'x' }]) {
      expect((await send('PATCH', path, bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('DELETE of a claimed template → 409 in-use', async () => {
    const created = (await (await send('POST', BASE, { builtin: 'dotnet-react' })).json()) as any;
    const project = await createProject(kit.db, { name: 'Gudang', ownerId: 'u1' });
    await claimTemplate(kit.db, project.id, created.id);

    expect(await answer(await send('DELETE', `${BASE}/${created.id}`))).toEqual([
      409,
      { error: expect.any(String), code: 'in-use' },
    ]);
  });
});
