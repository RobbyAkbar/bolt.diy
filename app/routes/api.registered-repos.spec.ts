import { createStaticHandler } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loader as hostReposLoader } from './api.git.hosts.$id.repos';
import * as projects from './api.projects';
import { action as createAction, loader as listLoader } from './api.registered-repos';
import { action as itemAction } from './api.registered-repos.$id';
import { migrate } from '~/lib/.server/db/migrations';
import { createGitHost } from '~/lib/.server/git/store';
import { asRole, createOrgTestEnv, TEST_MASTER_KEY } from '~/lib/.server/org/llm-test-kit';
import { loadMasterKey } from '~/lib/.server/settings/crypto';

const host = vi.hoisted(() => ({ getRepo: vi.fn(), hasBranch: vi.fn(), readFile: vi.fn(), listRepos: vi.fn() }));

vi.mock('~/lib/.server/git/hosts', async (orig) => ({
  ...(await orig<typeof import('~/lib/.server/git/hosts')>()),
  hostClient: () => host,
}));

const { queryRoute } = createStaticHandler([
  { path: '/api/git/hosts/:id/repos', loader: hostReposLoader },
  { path: '/api/registered-repos', loader: listLoader, action: createAction },
  { path: '/api/registered-repos/:id', action: itemAction },
  { path: '/api/projects', ...projects },
]);

const REPO = {
  path: 'corp/shop',
  name: 'shop',
  defaultBranch: 'main',
  empty: false,
  webUrl: 'https://git.corp/corp/shop',
};

describe('registered repos api', () => {
  let kit: ReturnType<typeof createOrgTestEnv>;
  let hostId: string;

  const send = (method: string, path: string, payload?: unknown, headers = asRole('developer')) => {
    const json = payload === undefined ? undefined : JSON.stringify(payload);

    return queryRoute(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(json ? { 'Content-Length': String(new TextEncoder().encode(json).length) } : {}),
          ...headers,
        },
        body: json,
      }),
      { requestContext: kit.context as any },
    ) as Promise<Response>;
  };

  const register = async (extra: Record<string, unknown> = {}) =>
    (await (
      await send('POST', '/api/registered-repos', { gitHostId: hostId, repoPath: 'corp/shop', ...extra })
    ).json()) as any;

  beforeEach(async () => {
    vi.resetAllMocks();
    kit = createOrgTestEnv();
    await migrate(kit.db);
    await kit.db.prepare("INSERT INTO role_mappings (grp, role) VALUES ('devs', 'developer')").run();

    const mk = (await loadMasterKey({ cloudflare: { env: { SECRETS_ENCRYPTION_KEY: TEST_MASTER_KEY } } }))!;

    hostId = (
      await createGitHost(kit.db, mk, {
        kind: 'gitlab',
        name: 'GL',
        baseUrl: 'https://git.corp',
        allowUserTokens: true,
        defaultNamespace: null,
        token: 'svc-token-000000',
      })
    ).id;
    host.getRepo.mockResolvedValue(REPO);
    host.hasBranch.mockReset();
    host.hasBranch.mockResolvedValue(true);
  });

  afterEach(() => vi.unstubAllEnvs());

  it('business → 403 on every route', async () => {
    const biz = asRole('business');
    expect((await send('GET', '/api/registered-repos', undefined, biz)).status).toBe(403);
    expect((await send('POST', '/api/registered-repos', { gitHostId: hostId, repoPath: 'a/b' }, biz)).status).toBe(403);
    expect((await send('PUT', '/api/registered-repos/x', { status: 'hidden' }, biz)).status).toBe(403);
    expect((await send('GET', `/api/git/hosts/${hostId}/repos`, undefined, biz)).status).toBe(403);
  });

  it('lists host repositories with the query, without a token in the answer', async () => {
    host.listRepos.mockResolvedValue([REPO]);

    const res = await send('GET', `/api/git/hosts/${hostId}/repos?q=sho`);
    expect(res.status).toBe(200);
    expect(host.listRepos).toHaveBeenCalledWith('sho');
    expect(JSON.stringify(await res.json())).not.toContain('svc-token');
    expect((await send('GET', '/api/git/hosts/nope/repos')).status).toBe(404);
  });

  it('a base branch the host does not have is refused; the default branch is not asked about; blank means default', async () => {
    const post = (baseBranch?: string) =>
      send('POST', '/api/registered-repos', { gitHostId: hostId, repoPath: 'corp/shop', baseBranch });

    host.hasBranch.mockResolvedValueOnce(false);

    const missing = await post('rilis');
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: 'Base branch not found on the host', code: 'no-branch' });
    expect(host.hasBranch).toHaveBeenCalledWith('corp/shop', 'rilis');

    host.hasBranch.mockRejectedValueOnce(new Error('down'));
    expect((await post('rilis')).status).toBe(502);

    host.hasBranch.mockClear();

    const blank = await post('');
    expect(blank.status).toBe(201);
    expect(((await blank.json()) as { baseBranch: string }).baseBranch).toBe(REPO.defaultBranch);
    expect(host.hasBranch).not.toHaveBeenCalled();
  });

  it('unknown or invisible repository → 400; empty repository → 400; bad path or branch → 400', async () => {
    host.getRepo.mockResolvedValueOnce(null);
    expect(await register()).toEqual({ error: 'Repository not found or not visible to the service account' });

    host.getRepo.mockResolvedValueOnce({ ...REPO, defaultBranch: null, empty: true });
    expect(await register()).toEqual({ error: 'Repository is empty', code: 'empty' });

    // GitLab still names a default branch for a repository without a commit.
    host.getRepo.mockResolvedValueOnce({ ...REPO, empty: true });
    expect(await register()).toEqual({ error: 'Repository is empty', code: 'empty' });

    expect((await send('POST', '/api/registered-repos', { gitHostId: hostId, repoPath: '../x' })).status).toBe(400);
    expect(
      (await send('POST', '/api/registered-repos', { gitHostId: hostId, repoPath: 'corp/shop', baseBranch: 'a..b' }))
        .status,
    ).toBe(400);
  });

  it('creates a draft with the default branch and name, audits it, and a second time → 409', async () => {
    const res = await send('POST', '/api/registered-repos', { gitHostId: hostId, repoPath: 'corp/shop' });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      status: 'draft',
      baseBranch: 'main',
      name: 'shop',
      audience: 'developer',
      repoPath: 'corp/shop',
    });
    expect((await send('POST', '/api/registered-repos', { gitHostId: hostId, repoPath: 'corp/shop' })).status).toBe(
      409,
    );
    expect((await (await send('GET', '/api/registered-repos')).json()) as any[]).toHaveLength(1);
    expect(
      (await kit.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'repo.registered'").first<any>()).n,
    ).toBe(1);
  });

  it('PUT active needs .rakit/run.json on the base branch', async () => {
    const repo = await register({ baseBranch: 'dev' });

    host.readFile.mockResolvedValueOnce(null);

    const no = await send('PUT', `/api/registered-repos/${repo.id}`, { status: 'active' });
    expect(no.status).toBe(409);
    expect(await no.json()).toMatchObject({ code: 'not-onboarded' });

    host.readFile.mockResolvedValueOnce('{}');

    const ok = await send('PUT', `/api/registered-repos/${repo.id}`, { status: 'active', audience: 'all' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ status: 'active', audience: 'all' });
    expect(host.readFile).toHaveBeenCalledWith('corp/shop', 'dev', '.rakit/run.json');

    const row = await kit.db.prepare("SELECT detail FROM audit_log WHERE action = 'repo.updated'").first<any>();
    expect(JSON.parse(row.detail)).toEqual({ status: 'active', audience: 'all' });
  });

  it('DELETE: developer → 403, admin → 204, referenced by a project → 409', async () => {
    const repo = await register();
    const path = `/api/registered-repos/${repo.id}`;

    expect((await send('DELETE', path)).status).toBe(403);

    await send('POST', '/api/projects', { name: 'P', registeredRepoId: repo.id });
    expect((await send('DELETE', path, undefined, asRole('admin'))).status).toBe(409);

    await kit.db.prepare('DELETE FROM projects').run();
    expect((await send('DELETE', path, undefined, asRole('admin'))).status).toBe(204);
  });

  describe('POST /api/projects with registeredRepoId', () => {
    it('business → 403; developer → 201 with kind existing and the four copied columns; hidden → 400', async () => {
      const repo = await register({ baseBranch: 'dev' });

      expect(
        (await send('POST', '/api/projects', { name: 'P', registeredRepoId: repo.id }, asRole('business'))).status,
      ).toBe(403);

      const res = await send('POST', '/api/projects', { name: 'P', registeredRepoId: repo.id });
      expect(res.status).toBe(201);

      const row = await kit.db
        .prepare('SELECT kind, registered_repo_id, git_host_id, repo_path, base_branch FROM projects')
        .first<any>();
      expect(row).toEqual({
        kind: 'existing',
        registered_repo_id: repo.id,
        git_host_id: hostId,
        repo_path: 'corp/shop',
        base_branch: 'dev',
      });

      await kit.db.prepare("UPDATE registered_repos SET status = 'hidden'").run();
      expect((await send('POST', '/api/projects', { name: 'Q', registeredRepoId: repo.id })).status).toBe(400);
      expect((await send('POST', '/api/projects', { name: 'Q', registeredRepoId: 'nope' })).status).toBe(400);
    });

    it('a body without registeredRepoId creates a plain project', async () => {
      expect((await send('POST', '/api/projects', { name: 'Plain' }, asRole('business'))).status).toBe(201);

      const row = await kit.db.prepare('SELECT kind, registered_repo_id FROM projects').first<any>();
      expect(row).toEqual({ kind: 'new', registered_repo_id: null });
    });
  });
});
