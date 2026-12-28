import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeSave } from './commit-message';
import { GitHostError } from './hosts/types';
import { gitSecretName, createGitHost } from './store';
import { ciLog, cloneRepo, publish, refreshPr, repoView, RepoFlowError, startCycle, syncBase } from './workflow';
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

const hostApi = vi.hoisted(() => ({
  createPullRequest: vi.fn(),
  getPullRequest: vi.fn(),
  findOpenPullRequest: vi.fn(),
  getPipelineStatus: vi.fn(),
  getJobLog: vi.fn(),
}));

vi.mock('~/lib/.server/git/hosts', async (orig) => ({
  ...(await orig<typeof import('~/lib/.server/git/hosts')>()),
  hostClient: (_h: unknown, token: string) => ({
    cloneUrl: (p: string) => `https://git.corp/${p}.git`,
    authHeader: () => `Authorization: Bearer ${token}`,
    ...hostApi,
  }),
}));

vi.mock('./commit-message', () => ({ describeSave: vi.fn() }));

const runtime = vi.mocked(callRuntime);
const describeMock = vi.mocked(describeSave);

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
  hostApi.createPullRequest.mockReset();
  hostApi.getPullRequest.mockReset();
  hostApi.findOpenPullRequest.mockReset();
  hostApi.getPipelineStatus.mockReset();
  hostApi.getPipelineStatus.mockResolvedValue(null);
  hostApi.getJobLog.mockReset();
  hostApi.findOpenPullRequest.mockResolvedValue(null);
  hostApi.createPullRequest.mockResolvedValue({
    id: '7',
    url: 'https://git.corp/corp/shop/-/merge_requests/7',
    state: 'open',
    title: 't',
  });
  describeMock.mockReset();
  describeMock.mockResolvedValue('Tambah formulir cuti');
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
const req = () => new Request('https://app.test/x', { method: 'POST' });

describe('workflow', () => {
  it('cloneRepo clones with the service token, fetches, branches rakit/<slug>/1 and stores it, no save point', async () => {
    await cloneRepo(env, ctx(), req());

    // A fresh clone has nothing to save; a save point would commit an untracked .rakit/ onto the local base.
    expect(reqs()).toEqual(['clone', 'fetch', 'branch']);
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
    await expect(startCycle(env, ctx(), req())).rejects.toMatchObject({ status: 409, code: 'pr-open' });
    expect(runtime).not.toHaveBeenCalled();

    await withProject({ prState: 'merged' });
    await startCycle(env, ctx(), req());
    expect(reqOf('branch').name).toBe(`rakit/${project.slug}/2`);
    expect(describeMock.mock.calls[0][3]).toBe('Titik simpan sebelum siklus baru');
    expect(reqOf('commit').message).toBe('Tambah formulir cuti');

    const stored = (await getProject(kit.db, project.id))!;
    expect([stored.cycle, stored.prId, stored.prUrl, stored.prState]).toEqual([2, null, null, null]);
  });

  it('startCycle after a half-finished clone (no work branch) skips the save point', async () => {
    await startCycle(env, ctx(), req());
    expect(reqs()).toEqual(['fetch', 'branch']);
    expect((await getProject(kit.db, project.id))!.workBranch).toBe(`rakit/${project.slug}/1`);
  });

  it('syncBase commits, fetches, merges and passes the runtime result through', async () => {
    expect(await syncBase(env, ctx(), req(), 'keep')).toEqual({ merged: false, conflicts: ['a'] });
    expect(reqs()).toEqual(['commit', 'fetch', 'merge']);
    expect(describeMock.mock.calls[0][3]).toBe('Titik simpan sebelum memperbarui dari induk');
    expect(reqOf('commit').message).toBe('Tambah formulir cuti');
    expect(reqOf('merge')).toMatchObject({ base: 'main', onConflict: 'keep' });
  });

  it('keeps a runtime refusal code and findings; not-running; other failures are 503 without text', async () => {
    const findings = [{ rule: 'key', file: '.env', commit: 'abc' }];
    runtime.mockRejectedValueOnce(new RuntimeError('Secrets found', 409, { code: 'secrets', findings }));
    await expect(syncBase(env, ctx(), req(), 'keep')).rejects.toMatchObject({
      status: 409,
      code: 'secrets',
      extra: { findings },
    });

    runtime.mockRejectedValueOnce(new RuntimeError('Sandbox is not running', 409));
    await expect(syncBase(env, ctx(), req(), 'keep')).rejects.toMatchObject({ status: 409, code: 'not-running' });

    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    runtime.mockRejectedValueOnce(new RuntimeError('internal trace', 500));
    await expect(syncBase(env, ctx(), req(), 'keep')).rejects.toMatchObject({
      status: 503,
      message: 'Runtime unavailable',
    });
    log.mockRestore();
  });

  it('no stored service token → 503 no-token, runtime untouched', async () => {
    await kit.db.prepare("UPDATE git_hosts SET svc_ciphertext = 'x', svc_key_fp = 'other'").run();
    await expect(cloneRepo(env, ctx(), req())).rejects.toMatchObject({ status: 503, code: 'no-token' });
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

  it('cloneRepo with replace asks the runtime to empty the folder; never once a work branch exists', async () => {
    await cloneRepo(env, ctx(), req(), true);
    expect(reqOf('clone')).toMatchObject({ op: 'clone', base: 'main', replace: true });

    runtime.mockClear();
    await withProject({ cycle: 1, workBranch: `rakit/${project.slug}/1` });
    await expect(cloneRepo(env, ctx(), req(), true)).rejects.toMatchObject({ status: 409, code: 'already-cloned' });
    expect(runtime).not.toHaveBeenCalled();
  });

  describe('publish', () => {
    const input = { title: 'Fitur stok', description: 'Isi' };
    const branch = () => `rakit/${project.slug}/1`;

    beforeEach(async () => {
      env = { ...env, user: { ...env.user, role: 'developer' } };
      await withProject({ cycle: 1, workBranch: branch() });
      runtime.mockImplementation(async (_c, _p, body: any) => {
        if (body.op === 'merge') {
          return { op: 'merge', merged: true, conflicts: [], head: 'h' } as never;
        }

        return { op: body.op, committed: false, head: 'h9' } as never;
      });
    });

    it('commits, fetches, merges, pushes with the user token, then creates the merge request once', async () => {
      expect(await publish(env, ctx(), req(), input)).toEqual({
        prUrl: 'https://git.corp/corp/shop/-/merge_requests/7',
        created: true,
      });
      expect(reqs()).toEqual(['commit', 'fetch', 'merge', 'push']);
      expect(describeMock.mock.calls[0][3]).toBe('Titik simpan sebelum dikirim');
      expect(reqOf('commit').message).toBe('Tambah formulir cuti');
      expect(reqOf('merge')).toMatchObject({ base: 'main', onConflict: 'abort' });
      expect(reqOf('push')).toEqual({
        op: 'push',
        remote: { url: 'https://git.corp/corp/shop.git', authHeader: 'Authorization: Bearer user-token-00000' },
        base: 'main',
        branch: branch(),
      });
      expect(hostApi.createPullRequest).toHaveBeenCalledWith('corp/shop', {
        source: branch(),
        target: 'main',
        title: 'Fitur stok',
        body: `Isi\n\n---\nDiajukan lewat RakIT oleh ${env.user.name}.\nProyek: Gudang\nBranch: ${branch()} → main`,
      });

      const stored = (await getProject(kit.db, project.id))!;
      expect([stored.prId, stored.prUrl, stored.prState]).toEqual([
        '7',
        'https://git.corp/corp/shop/-/merge_requests/7',
        'open',
      ]);

      runtime.mockClear();
      expect((await publish({ ...env, project: stored }, ctx(), req(), input)).created).toBe(false);
      expect(reqs()).toEqual(['commit', 'fetch', 'merge', 'push']);
      expect(hostApi.createPullRequest).toHaveBeenCalledTimes(1);
    });

    it('a user without a stored token pushes with the service token', async () => {
      const eko = await kit.user('dev-eko');
      await publish({ ...eko, project: env.project, role: 'owner' }, ctx(), req(), input);
      expect(reqOf('push').remote.authHeader).toBe('Authorization: Bearer svc-token-000000');
    });

    it('merge conflicts → 409 conflict with the files; nothing pushed, no merge request', async () => {
      runtime.mockImplementation(async (_c, _p, body: any) =>
        body.op === 'merge' ? ({ op: 'merge', merged: false, conflicts: ['a.ts'], head: 'h' } as never) : ({} as never),
      );
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({
        status: 409,
        code: 'conflict',
        extra: { conflicts: ['a.ts'] },
      });
      expect(reqs()).not.toContain('push');
      expect(hostApi.createPullRequest).not.toHaveBeenCalled();
    });

    it('push refused → 409 rejected, no merge request; no work branch → 409 no-branch; business → 403', async () => {
      runtime.mockImplementation(async (_c, _p, body: any) => {
        if (body.op === 'push') {
          throw new RuntimeError('Push rejected', 409, { code: 'rejected' });
        }

        return { op: body.op, merged: true, conflicts: [] } as never;
      });
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({ status: 409, code: 'rejected' });
      expect(hostApi.createPullRequest).not.toHaveBeenCalled();

      await expect(
        publish({ ...env, user: { ...env.user, role: 'business' } }, ctx(), req(), input),
      ).rejects.toMatchObject({ status: 403, code: 'forbidden' });

      runtime.mockClear();
      await withProject({ workBranch: null });
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({ status: 409, code: 'no-branch' });
      expect(runtime).not.toHaveBeenCalled();
    });

    describe('a push refused because the host has commits the workspace lacks', () => {
      // What the runtime answers around the refused push: the checked-out branch, the fetch and the merge of the host's copy.
      const refused = (host: { on?: string; fetch?: string; merged?: boolean; head?: string } = {}) =>
        runtime.mockImplementation(async (_c, _p, body: any) => {
          if (body.op === 'push') {
            throw new RuntimeError('Push rejected', 409, { code: 'rejected' });
          }

          if (body.op === 'status') {
            return { op: 'status', branch: host.on ?? branch(), head: 'h1' } as never;
          }

          if (body.op === 'fetch' && body.base === branch() && host.fetch) {
            throw new RuntimeError('No such branch', 409, { code: host.fetch });
          }

          if (body.op === 'merge' && body.base === branch()) {
            return {
              op: 'merge',
              merged: host.merged ?? true,
              conflicts: host.merged === false ? ['a.ts'] : [],
              head: host.head ?? 'h2',
            } as never;
          }

          return { op: body.op, merged: true, conflicts: [], head: 'h1' } as never;
        });

      it('merges the host branch into the workspace with the service token and sends nothing: the user looks first', async () => {
        refused();
        await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({ status: 409, code: 'host-merged' });
        expect(reqs()).toEqual(['commit', 'fetch', 'merge', 'push', 'status', 'fetch', 'merge']);

        const [, , , , , fetch, merge] = runtime.mock.calls.map(([, , body]) => body as any);
        expect(fetch).toMatchObject({
          base: branch(),
          remote: { authHeader: 'Authorization: Bearer svc-token-000000' },
        });
        expect(merge).toMatchObject({ base: branch(), onConflict: 'keep' });
        expect(hostApi.createPullRequest).not.toHaveBeenCalled();
      });

      it('conflicts stay open in the workspace → 409 host-ahead with the files', async () => {
        refused({ merged: false });
        await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({
          status: 409,
          code: 'host-ahead',
          extra: { conflicts: ['a.ts'] },
        });
      });

      it.each([
        ['another branch is checked out', { on: 'experiment' }, ['status']],
        ['the host has no such branch', { fetch: 'no-base' }, ['status', 'fetch']],
        ['the merge brought nothing in', { head: 'h1' }, ['status', 'fetch', 'merge']],
      ])('%s → the refusal stays 409 rejected', async (_n, host, after) => {
        refused(host);
        await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({ status: 409, code: 'rejected' });
        expect(reqs().slice(4)).toEqual(after);
      });

      it('a service-token failure while fetching the host branch is not blamed on the personal token', async () => {
        refused({ fetch: 'auth' });

        const error = await publish(env, ctx(), req(), input).catch((e) => e);
        expect(error).toMatchObject({ status: 409, code: 'auth' });
        expect(error.extra).toBeUndefined();
      });
    });

    it('a secrets refusal names where the unsent commits begin: the host branch if it has one, else the base', async () => {
      const secrets = (sent: boolean) =>
        runtime.mockImplementation(async (_c, _p, body: any) => {
          if (body.op === 'push') {
            throw new RuntimeError('Secrets', 409, {
              code: 'secrets',
              findings: [{ rule: 'r', file: '.env', commit: 'abc' }],
            });
          }

          if (body.op === 'fetch' && body.base === branch() && !sent) {
            throw new RuntimeError('No such branch', 409, { code: 'no-base' });
          }

          return { op: body.op, merged: true, conflicts: [], head: 'h1' } as never;
        });

      secrets(true);
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({
        code: 'secrets',
        extra: { findings: [{ rule: 'r', file: '.env', commit: 'abc' }], resetRef: `origin/${branch()}` },
      });

      secrets(false);
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({
        code: 'secrets',
        extra: { resetRef: 'origin/main' },
      });
    });

    it('a stored work branch that is not a RakIT branch is refused before the runtime is called', async () => {
      await withProject({ workBranch: 'main' });
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({ status: 400, code: 'bad-branch' });
      expect(runtime).not.toHaveBeenCalled();
    });

    it('host auth failure → 409 auth with tokenSource; existing merge request → 409 pr-exists', async () => {
      hostApi.createPullRequest.mockRejectedValueOnce(new GitHostError('nope', 'auth'));
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({
        status: 409,
        code: 'auth',
        extra: { tokenSource: 'user' },
      });

      const kept = (await getProject(kit.db, project.id))!;
      expect([kept.prId, kept.prUrl, kept.prState]).toEqual([null, null, null]);

      hostApi.createPullRequest.mockRejectedValueOnce(new GitHostError('dup', 'conflict'));
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({ status: 409, code: 'pr-exists' });

      // The lookup itself failing changes nothing about that answer.
      hostApi.createPullRequest.mockRejectedValueOnce(new GitHostError('dup', 'conflict'));
      hostApi.findOpenPullRequest.mockRejectedValueOnce(new GitHostError('down', 'unreachable'));
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({ status: 409, code: 'pr-exists' });
    });

    it('a merge request the host already has for the branch is adopted, not refused', async () => {
      const url = 'https://git.corp/corp/shop/-/merge_requests/9';
      hostApi.createPullRequest.mockRejectedValueOnce(new GitHostError('dup', 'conflict'));
      hostApi.findOpenPullRequest.mockResolvedValueOnce({ id: '9', url, state: 'open', title: 'lama' });

      expect(await publish(env, ctx(), req(), input)).toEqual({ prUrl: url, created: false, adopted: true });
      expect(hostApi.findOpenPullRequest).toHaveBeenCalledWith('corp/shop', { source: branch(), target: 'main' });

      const stored = (await getProject(kit.db, project.id))!;
      expect([stored.prId, stored.prUrl, stored.prState]).toEqual(['9', url, 'open']);

      const rows = await kit.db.prepare("SELECT detail FROM audit_log WHERE action = 'project.pr_adopted'").all();
      expect(rows.results.map((r: any) => JSON.parse(r.detail))).toEqual([
        { prId: '9', branch: branch(), tokenSource: 'user' },
      ]);
    });

    it('other host failures after a push become fixed-message flow errors; the PR columns stay unset', async () => {
      hostApi.createPullRequest.mockRejectedValueOnce(new GitHostError('secret host text', 'unreachable'));
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({
        status: 503,
        code: 'host-unreachable',
        message: 'Git host unreachable',
      });
      expect(reqs()).toContain('push');

      const kept = (await getProject(kit.db, project.id))!;
      expect([kept.prId, kept.prUrl, kept.prState]).toEqual([null, null, null]);

      hostApi.createPullRequest.mockRejectedValueOnce(new GitHostError('secret host text', 'failed'));
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({ status: 502, code: 'host-failed' });
    });

    it('a runtime push refusal with code auth → 409 auth with tokenSource', async () => {
      runtime.mockImplementation(async (_c, _p, body: any) => {
        if (body.op === 'push') {
          throw new RuntimeError('Auth failed', 409, { code: 'auth' });
        }

        return { op: body.op, merged: true, conflicts: [] } as never;
      });
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({
        status: 409,
        code: 'auth',
        extra: { tokenSource: 'user' },
      });
    });

    it('a send refused for the token is in the audit log and marks the user token; a send that works clears the mark', async () => {
      const refusedAt = async () =>
        (await kit.db.prepare("SELECT refused_at FROM user_secrets WHERE name LIKE 'git.%'").first<any>())?.refused_at;
      const refusals = async () =>
        (await kit.db.prepare("SELECT detail FROM audit_log WHERE action = 'project.send_refused'").all()).results.map(
          (r: any) => JSON.parse(r.detail),
        );

      const works = runtime.getMockImplementation()!;

      runtime.mockImplementation(async (c, p, body: any) => {
        if (body.op === 'push') {
          throw new RuntimeError('Auth failed', 409, { code: 'auth' });
        }

        return works(c, p, body);
      });
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({ code: 'auth' });
      expect(await refusals()).toEqual([{ branch: branch(), reason: 'auth', tokenSource: 'user' }]);
      expect(await refusedAt()).toMatch(/^20\d\d-/);

      // Pushed, then the host's API refuses the same token: recorded as well.
      runtime.mockImplementation(works);
      hostApi.createPullRequest.mockRejectedValueOnce(new GitHostError('nope', 'auth'));
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({ code: 'auth' });
      expect(await refusals()).toHaveLength(2);
      expect(await refusedAt()).toMatch(/^20\d\d-/);

      await publish(env, ctx(), req(), input);
      expect(await refusedAt()).toBeNull();
      expect(await refusals()).toHaveLength(2);

      // The base is fetched with the service token: its refusal is recorded as that, and marks nobody's own token.
      runtime.mockImplementation(async (c, p, body: any) => {
        if (body.op === 'fetch') {
          throw new RuntimeError('Auth failed', 409, { code: 'auth' });
        }

        return works(c, p, body);
      });
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({ code: 'auth' });
      expect((await refusals()).at(-1)).toEqual({ branch: branch(), reason: 'auth', tokenSource: 'service' });
      expect(await refusedAt()).toBeNull();
    });

    it("marks only the sender's own token", async () => {
      const mk = (await loadMasterKey(kit.context as any))!;
      await putSecret(kit.db, mk, 'someone-else', gitSecretName(project.gitHostId!), 'other-token-0000');
      runtime.mockImplementation(async (_c, _p, body: any) => {
        if (body.op === 'push') {
          throw new RuntimeError('Auth failed', 409, { code: 'auth' });
        }

        return { op: body.op, merged: true, conflicts: [] } as never;
      });
      await expect(publish(env, ctx(), req(), input)).rejects.toMatchObject({ code: 'auth' });

      const rows = await kit.db.prepare('SELECT user_id, refused_at FROM user_secrets ORDER BY refused_at').all<any>();
      expect(rows.results.map((r) => [r.user_id === 'someone-else', r.refused_at === null])).toEqual([
        [true, true],
        [false, false],
      ]);
    });

    it('refreshPr: a host auth failure → 409 auth with the read source', async () => {
      await withProject({ prId: '7', prUrl: 'https://x/7', prState: 'open' });
      hostApi.getPullRequest.mockRejectedValueOnce(new GitHostError('nope', 'auth'));
      await expect(refreshPr(env, ctx())).rejects.toMatchObject({
        status: 409,
        code: 'auth',
        extra: { tokenSource: 'service' },
      });
    });

    it('refreshPr stores the host state; nothing to do without a merge request', async () => {
      await refreshPr(env, ctx());
      expect(hostApi.getPullRequest).not.toHaveBeenCalled();

      await withProject({ prId: '7', prUrl: 'https://x/7', prState: 'open' });
      hostApi.getPullRequest.mockResolvedValueOnce({ id: '7', url: 'https://x/7', state: 'merged', title: 't' });
      await refreshPr(env, ctx());
      expect(hostApi.getPullRequest).toHaveBeenCalledWith('corp/shop', '7');
      expect((await getProject(kit.db, project.id))!.prState).toBe('merged');
    });

    const open = () => withProject({ prId: '7', prUrl: 'https://x/7', prState: 'open' });

    const prIs = (state: 'open' | 'merged') =>
      hostApi.getPullRequest.mockResolvedValue({ id: '7', url: 'https://x/7', state, title: 't' });

    const job = (n: number) => ({ id: `${n}`, name: `job${n}`, stage: 'test' });

    const failed = (patch: object = {}) =>
      hostApi.getPipelineStatus.mockResolvedValue({
        id: '9',
        url: 'https://x/p/9',
        state: 'failed',
        failedJobs: [job(1)],
        error: null,
        ...patch,
      });

    it('refreshPr returns the pipeline of an open request, failed jobs by name', async () => {
      await open();
      prIs('open');
      failed({ failedJobs: [job(1), job(2)] });
      expect(await refreshPr(env, ctx())).toEqual({
        state: 'failed',
        url: 'https://x/p/9',
        failedJobs: ['job1', 'job2'],
      });
      expect(hostApi.getPipelineStatus).toHaveBeenCalledWith('corp/shop', '7');
    });

    it('refreshPr: a merged request → null without reading a pipeline', async () => {
      await open();
      prIs('merged');
      expect(await refreshPr(env, ctx())).toBeNull();
      expect(hostApi.getPipelineStatus).not.toHaveBeenCalled();
    });

    it('refreshPr: a failed pipeline read → unknown, the request state still saved, only the code logged', async () => {
      await withProject({ prId: '7', prUrl: 'https://x/7', prState: 'closed' });
      prIs('open');
      hostApi.getPipelineStatus.mockRejectedValue(new GitHostError('x', 'auth'));

      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(await refreshPr(env, ctx())).toEqual({ state: 'unknown', url: null, failedJobs: [] });
      expect(log.mock.calls).toEqual([['[git] pipeline read failed auth']]);
      log.mockRestore();
      expect((await getProject(kit.db, project.id))!.prState).toBe('open');
    });

    it('refreshPr: an answer the adapter cannot read → unknown, the request state still saved', async () => {
      await withProject({ prId: '7', prUrl: 'https://x/7', prState: 'closed' });
      prIs('open');
      hostApi.getPipelineStatus.mockRejectedValue(new TypeError('x'));

      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      expect(await refreshPr(env, ctx())).toEqual({ state: 'unknown', url: null, failedJobs: [] });
      expect(log.mock.calls).toEqual([['[git] pipeline read failed error']]);
      log.mockRestore();
      expect((await getProject(kit.db, project.id))!.prState).toBe('open');
    });

    it('ciLog refuses a failed pipeline with no job log and no host error', async () => {
      await open();
      failed({ failedJobs: [] });
      await expect(ciLog(env, ctx())).rejects.toMatchObject({ status: 409, code: 'ci-no-log' });
    });

    it('ciLog refuses without an open request or a failed pipeline', async () => {
      await expect(ciLog(env, ctx())).rejects.toMatchObject({ status: 409, code: 'no-pr' });

      await withProject({ prId: '7', prUrl: 'https://x/7', prState: 'merged' });
      await expect(ciLog(env, ctx())).rejects.toMatchObject({ status: 409, code: 'no-pr' });

      await open();
      await expect(ciLog(env, ctx())).rejects.toMatchObject({ status: 409, code: 'ci-not-failed' });
      failed({ state: 'passed' });
      await expect(ciLog(env, ctx())).rejects.toMatchObject({ status: 409, code: 'ci-not-failed' });
      expect(hostApi.getJobLog).not.toHaveBeenCalled();
    });

    it('ciLog reads the first 3 failed jobs, 200 lines each, cut to the last 16000 characters', async () => {
      await open();
      failed({ failedJobs: [1, 2, 3, 4, 5].map(job) });
      hostApi.getJobLog
        .mockResolvedValueOnce(`${'a'.repeat(24_000)}${'b'.repeat(16_000)}`)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('boom');

      expect(await ciLog(env, ctx())).toEqual({
        jobs: [
          { name: 'job1', stage: 'test', tail: 'b'.repeat(16_000) },
          { name: 'job2', stage: 'test', tail: '' },
          { name: 'job3', stage: 'test', tail: 'boom' },
        ],
        error: null,
      });
      expect(hostApi.getJobLog.mock.calls).toEqual(['1', '2', '3'].map((id) => ['corp/shop', id, 200]));
    });

    it('ciLog: a pipeline that failed before any job gives the host error; a host failure is mapped', async () => {
      await open();
      failed({ failedJobs: [], error: 'bad yaml' });
      expect(await ciLog(env, ctx())).toEqual({ jobs: [], error: 'bad yaml' });

      failed();
      hostApi.getJobLog.mockRejectedValueOnce(new GitHostError('host text', 'unreachable'));
      await expect(ciLog(env, ctx())).rejects.toMatchObject({ status: 503, code: 'host-unreachable' });
    });
  });
});
