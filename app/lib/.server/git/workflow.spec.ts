import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitSecretName, createGitHost } from './store';
import { cloneRepo, repoView, RepoFlowError, startCycle, syncBase } from './workflow';
import type { ProjectEnv } from '~/lib/.server/projects/access';
import { createProject, getProject, updateProjectGit, type Project } from '~/lib/.server/projects/store';
import { projectsKit } from '~/lib/.server/projects/test-kit';
import { RuntimeError, callRuntime } from '~/lib/.server/runtime/client';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { putSecret } from '~/lib/.server/settings/store';

vi.mock('~/lib/.server/runtime/client', async (orig) => ({
  ...(await orig<typeof import('~/lib/.server/runtime/client')>()),
  callRuntime: vi.fn(),
}));

vi.mock('~/lib/.server/git/hosts', async (orig) => ({
  ...(await orig<typeof import('~/lib/.server/git/hosts')>()),
  hostClient: (_h: unknown, token: string) => ({
    cloneUrl: (p: string) => `https://git.corp/${p}.git`,
    authHeader: () => `Authorization: Bearer ${token}`,
  }),
}));

const runtime = vi.mocked(callRuntime);

let kit: Awaited<ReturnType<typeof projectsKit>>;
let env: ProjectEnv;
let project: Project;

const reqs = () => runtime.mock.calls.map((c) => (c[2] as { op: string }).op);
const reqOf = (op: string) => runtime.mock.calls.map((c) => c[2] as any).find((r) => r.op === op);

const withProject = async (patch: Parameters<typeof updateProjectGit>[2] = {}) => {
  await updateProjectGit(kit.db, project.id, patch);
  env = { ...env, project: (await getProject(kit.db, project.id))! };
};

beforeEach(async () => {
  runtime.mockReset();
  runtime.mockImplementation(async (_c, _p, body: any) => {
    if (body.op === 'merge') {
      return { op: 'merge', merged: false, conflicts: ['a'], head: 'h' } as never;
    }

    return {
      op: body.op,
      committed: false,
      head: 'h',
      initialized: true,
      dirty: false,
      branch: 'b',
      merging: false,
      conflicts: [],
    } as never;
  });
  kit = await projectsKit();

  const ani = await kit.user('ani');
  const mk = (await loadMasterKey(kit.context as any))!;

  const host = await createGitHost(kit.db, mk, {
    kind: 'gitlab',
    name: 'GL',
    baseUrl: 'https://git.corp',
    allowUserTokens: true,
    defaultNamespace: null,
    token: 'svc-token-000000',
  });

  await putSecret(kit.db, mk, ani.userId, gitSecretName(host.id), 'user-token-00000');
  project = await createProject(kit.db, {
    name: 'Gudang',
    ownerId: ani.userId,
    repo: { id: 'r1', gitHostId: host.id, repoPath: 'corp/shop', baseBranch: 'main' },
  });
  env = { ...ani, project, role: 'owner' };
});

afterEach(() => vi.unstubAllEnvs());

const ctx = () => kit.context as any;

describe('workflow', () => {
  it('cloneRepo clones with the service token, fetches, branches rakit/<slug>/1 and stores it', async () => {
    await cloneRepo(env, ctx());

    expect(reqs()).toEqual(['clone', 'commit', 'fetch', 'branch']);
    expect(reqOf('clone')).toEqual({
      op: 'clone',
      remote: { url: 'https://git.corp/corp/shop.git', authHeader: 'Authorization: Bearer svc-token-000000' },
      base: 'main',
    });
    expect(reqOf('branch')).toEqual({ op: 'branch', name: `rakit/${project.slug}/1`, base: 'main' });
    expect(runtime.mock.calls.find((c) => (c[2] as any).op === 'clone')![3]).toBe(310_000);

    const stored = (await getProject(kit.db, project.id))!;
    expect([stored.workBranch, stored.cycle]).toEqual([`rakit/${project.slug}/1`, 1]);
  });

  it('startCycle: open PR → pr-open without a runtime call; merged PR → next branch, PR columns cleared', async () => {
    await withProject({
      cycle: 1,
      workBranch: `rakit/${project.slug}/1`,
      prId: '7',
      prUrl: 'https://x/7',
      prState: 'open',
    });
    await expect(startCycle(env, ctx())).rejects.toMatchObject({ status: 409, code: 'pr-open' });
    expect(runtime).not.toHaveBeenCalled();

    await withProject({ prState: 'merged' });
    await startCycle(env, ctx());
    expect(reqOf('branch').name).toBe(`rakit/${project.slug}/2`);
    expect(reqOf('commit').message).toBe('Titik simpan sebelum siklus baru');

    const stored = (await getProject(kit.db, project.id))!;
    expect([stored.cycle, stored.prId, stored.prUrl, stored.prState]).toEqual([2, null, null, null]);
  });

  it('syncBase commits, fetches, merges and passes the runtime result through', async () => {
    expect(await syncBase(env, ctx(), 'keep')).toEqual({ merged: false, conflicts: ['a'] });
    expect(reqs()).toEqual(['commit', 'fetch', 'merge']);
    expect(reqOf('commit').message).toBe('Titik simpan sebelum memperbarui dari induk');
    expect(reqOf('merge')).toMatchObject({ base: 'main', onConflict: 'keep' });
  });

  it('keeps a runtime refusal code and findings; not-running; other failures are 503 without text', async () => {
    const findings = [{ rule: 'key', file: '.env', commit: 'abc' }];
    runtime.mockRejectedValueOnce(new RuntimeError('Secrets found', 409, { code: 'secrets', findings }));
    await expect(syncBase(env, ctx(), 'keep')).rejects.toMatchObject({
      status: 409,
      code: 'secrets',
      extra: { findings },
    });

    runtime.mockRejectedValueOnce(new RuntimeError('Sandbox is not running', 409));
    await expect(syncBase(env, ctx(), 'keep')).rejects.toMatchObject({ status: 409, code: 'not-running' });

    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    runtime.mockRejectedValueOnce(new RuntimeError('internal trace', 500));
    await expect(syncBase(env, ctx(), 'keep')).rejects.toMatchObject({ status: 503, message: 'Runtime unavailable' });
    log.mockRestore();
  });

  it('no stored service token → 503 no-token, runtime untouched', async () => {
    await kit.db.prepare("UPDATE git_hosts SET svc_ciphertext = 'x', svc_key_fp = 'other'").run();
    await expect(cloneRepo(env, ctx())).rejects.toMatchObject({ status: 503, code: 'no-token' });
    expect(runtime).not.toHaveBeenCalled();
    expect(new RepoFlowError(503, 'no-token', 'm')).toBeInstanceOf(Error);
  });

  it('repoView: status null when the workspace is not running; business cannot publish', async () => {
    runtime.mockRejectedValueOnce(new RuntimeError('Sandbox is not running', 409));

    const view = await repoView({ ...env, user: { ...env.user, role: 'business' } }, ctx());
    expect(view).toMatchObject({
      connected: true,
      git: null,
      canPublish: false,
      host: { name: 'GL' },
      repoPath: 'corp/shop',
    });
  });
});
