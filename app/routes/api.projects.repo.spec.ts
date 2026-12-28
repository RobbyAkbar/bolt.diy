import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { action, loader } from './api.projects.$id.repo';
import { describeSave } from '~/lib/.server/git/commit-message';
import { GitHostError } from '~/lib/.server/git/hosts/types';
import { createGitHost } from '~/lib/.server/git/store';
import { acquireLease } from '~/lib/.server/projects/leases';
import { createProject, setMember, type Project } from '~/lib/.server/projects/store';
import { projectsKit } from '~/lib/.server/projects/test-kit';
import { RuntimeError, callRuntime } from '~/lib/.server/runtime/client';
import { loadMasterKey } from '~/lib/.server/settings/crypto';

vi.mock('~/lib/.server/runtime/client', async (orig) => ({
  ...(await orig<typeof import('~/lib/.server/runtime/client')>()),
  callRuntime: vi.fn(),
}));

vi.mock('~/lib/.server/git/hosts', async (orig) => ({
  ...(await orig<typeof import('~/lib/.server/git/hosts')>()),
  hostClient: (_h: unknown, token: string) => ({
    cloneUrl: (p: string) => `https://git.corp/${p}.git`,
    authHeader: () => `Authorization: Bearer ${token}`,
    ...hostApi,
  }),
}));

const hostApi = vi.hoisted(() => ({
  createPullRequest: vi.fn(),
  getPullRequest: vi.fn(),
  findOpenPullRequest: vi.fn(),
  getPipelineStatus: vi.fn(),
  getJobLog: vi.fn(),
}));

vi.mock('~/lib/.server/git/commit-message', () => ({ describeSave: vi.fn() }));

const runtime = vi.mocked(callRuntime);
const describeMock = vi.mocked(describeSave);
const TOKEN = 'svc-token-000000';

let kit: Awaited<ReturnType<typeof projectsKit>>;
let project: Project;
let plain: Project;
let repo: string;

beforeEach(async () => {
  hostApi.createPullRequest.mockReset();
  hostApi.createPullRequest.mockResolvedValue({ id: '7', url: 'https://git.corp/mr/7', state: 'open', title: 't' });
  hostApi.getPipelineStatus.mockReset();
  hostApi.getPipelineStatus.mockResolvedValue(null);
  hostApi.getJobLog.mockReset();
  hostApi.getPullRequest.mockReset();
  hostApi.getPullRequest.mockResolvedValue({ id: '7', url: 'https://git.corp/mr/7', state: 'merged', title: 't' });
  describeMock.mockReset();
  describeMock.mockResolvedValue('Tambah formulir cuti');
  runtime.mockReset();
  runtime.mockImplementation(async (_c, _p, body: any) => {
    return {
      op: body.op,
      committed: false,
      head: 'h',
      initialized: true,
      dirty: false,
      branch: 'b',
      merging: false,
      conflicts: [],
      merged: true,
    } as never;
  });
  kit = await projectsKit([{ path: '/api/projects/:id/repo', loader, action }]);

  const [ani, budi, vera, dev, fira] = await Promise.all(
    ['ani', 'budi', 'vera', 'dev-eko', 'dev-fira'].map((s) => kit.user(s)),
  );

  const mk = (await loadMasterKey(kit.context as any))!;

  const host = await createGitHost(kit.db, mk, {
    kind: 'gitlab',
    name: 'GL',
    baseUrl: 'https://git.corp',
    allowUserTokens: false,
    defaultNamespace: null,
    token: TOKEN,
  });

  project = await createProject(kit.db, {
    name: 'Gudang',
    ownerId: ani.userId,
    repo: { id: 'r1', gitHostId: host.id, repoPath: 'corp/shop', baseBranch: 'main' },
  });
  plain = await createProject(kit.db, { name: 'Polos', ownerId: ani.userId });
  await setMember(kit.db, project.id, budi.userId, 'editor', ani.userId);
  await setMember(kit.db, project.id, vera.userId, 'viewer', ani.userId);
  await setMember(kit.db, project.id, dev.userId, 'editor', ani.userId);
  await setMember(kit.db, project.id, fira.userId, 'editor', ani.userId);
  await setMember(kit.db, plain.id, dev.userId, 'editor', ani.userId);
  repo = `/api/projects/${project.id}/repo`;
});

afterEach(() => vi.unstubAllEnvs());

describe('/api/projects/:id/repo', () => {
  it('viewer GET → 200 with git null when the runtime answers 409; non-member 404', async () => {
    runtime.mockRejectedValueOnce(new RuntimeError('Sandbox is not running', 409));

    const res = await call('vera', 'GET', repo);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ connected: true, git: null, repoPath: 'corp/shop', canPublish: false });
    expect((await call('nina', 'GET', repo)).status).toBe(404);
  });

  it('refusals: business lease holder 403; editor without the lease 409; no repository 400; bad op 400 — runtime untouched', async () => {
    expect((await call('budi', 'POST', repo, { op: 'clone' })).status).toBe(403);

    await acquireLease(kit.db, project.id, (await kit.user('dev-eko')).userId, Date.now());
    expect((await call('dev-eko', 'POST', repo, { op: 'clone' })).status).toBe(200);
    runtime.mockClear();
    expect((await call('dev-fira', 'POST', repo, { op: 'start' })).status).toBe(409);

    const none = await call('dev-eko', 'POST', `/api/projects/${plain.id}/repo`, { op: 'clone' });
    expect(none.status).toBe(400);
    expect(await none.json()).toMatchObject({ code: 'not-connected' });
    expect((await call('dev-eko', 'POST', repo, { op: 'nope' })).status).toBe(400);
    expect(runtime).not.toHaveBeenCalled();
  });

  it('clone audits project.cloned once; no response contains the token or header; refusal code passes through', async () => {
    const res = await call('dev-eko', 'POST', repo, { op: 'clone' });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('Authorization');
    expect(JSON.parse(text)).toMatchObject({ workBranch: `rakit/${project.slug}/1`, cycle: 1 });

    const rows = (await kit.db.prepare("SELECT detail FROM audit_log WHERE action = 'project.cloned'").all()).results;
    expect(rows).toEqual([{ detail: JSON.stringify({ repoPath: 'corp/shop', baseBranch: 'main' }) }]);

    // Asked again with `replace` once the code is there: refused, and the workspace is not touched.
    runtime.mockClear();

    const again = await call('dev-eko', 'POST', repo, { op: 'clone', replace: true });
    expect([again.status, ((await again.json()) as any).code]).toEqual([409, 'already-cloned']);
    expect(runtime).not.toHaveBeenCalled();

    runtime.mockRejectedValueOnce(new RuntimeError('Merge in progress', 409, { code: 'merging' }));

    const refused = await call('dev-eko', 'POST', repo, { op: 'sync' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'Merge in progress', code: 'merging' });
  });

  it('start, sync and publish commit the described subject, each with its template as the fallback', async () => {
    const saved = async (op: string, extra = {}) => {
      runtime.mockClear();
      describeMock.mockClear();
      expect((await call('dev-eko', 'POST', repo, { op, ...extra })).status).toBe(200);

      const commit = runtime.mock.calls.map((c) => c[2] as any).find((r) => r.op === 'commit');

      return [describeMock.mock.calls[0][3], commit.message];
    };

    await call('dev-eko', 'POST', repo, { op: 'clone' });

    expect(await saved('start')).toEqual(['Titik simpan sebelum siklus baru', 'Tambah formulir cuti']);
    expect(await saved('sync')).toEqual(['Titik simpan sebelum memperbarui dari induk', 'Tambah formulir cuti']);
    expect(await saved('publish', { title: 'Judul' })).toEqual([
      'Titik simpan sebelum dikirim',
      'Tambah formulir cuti',
    ]);
  });
});

const auditRows = async (action: string) =>
  (await kit.db.prepare('SELECT detail FROM audit_log WHERE action = ?').bind(action).all()).results.map((r: any) =>
    JSON.parse(r.detail),
  );

describe('/api/projects/:id/repo — merge steps and sending out', () => {
  const ops = () => runtime.mock.calls.map((c) => c[2] as any);

  it('merge-continue passes the session user as author, merge-abort passes nothing; both answer the RepoView', async () => {
    const cont = await call('dev-eko', 'POST', repo, { op: 'merge-continue' });
    expect(cont.status).toBe(200);
    expect(await cont.json()).toMatchObject({ connected: true, repoPath: 'corp/shop' });
    expect(ops()[0]).toEqual({
      op: 'merge-continue',
      author: { name: expect.any(String), email: expect.any(String) },
    });

    runtime.mockClear();
    expect((await call('dev-eko', 'POST', repo, { op: 'merge-abort' })).status).toBe(200);
    expect(ops()[0]).toEqual({ op: 'merge-abort' });
  });

  it('publish: business 403; empty or two-line title 400; runtime untouched', async () => {
    expect((await call('budi', 'POST', repo, { op: 'publish', title: 'x' })).status).toBe(403);
    expect((await call('dev-eko', 'POST', repo, { op: 'publish', title: '' })).status).toBe(400);
    expect((await call('dev-eko', 'POST', repo, { op: 'publish', title: 'a\nb' })).status).toBe(400);
    expect((await call('dev-eko', 'POST', repo, { op: 'publish', title: 'x'.repeat(201) })).status).toBe(400);
    expect(runtime).not.toHaveBeenCalled();
  });

  it('publish audits pr_opened then pushed, without tokens', async () => {
    await call('dev-eko', 'POST', repo, { op: 'clone' });

    const res = await call('dev-eko', 'POST', repo, { op: 'publish', title: 'Fitur', description: 'Isi' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).pr).toEqual({ id: '7', url: 'https://git.corp/mr/7', state: 'open' });
    expect(await auditRows('project.pr_opened')).toEqual([
      { prId: '7', branch: `rakit/${project.slug}/1`, tokenSource: 'service' },
    ]);

    await call('dev-eko', 'POST', repo, { op: 'publish', title: 'Fitur' });
    expect(await auditRows('project.pushed')).toEqual([
      { branch: `rakit/${project.slug}/1`, head: 'h', tokenSource: 'service' },
    ]);

    const all = JSON.stringify((await kit.db.prepare('SELECT detail FROM audit_log').all()).results);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain('Authorization');
  });

  it('a send that adopts the merge request the host already has marks its answer; an ordinary send does not', async () => {
    await call('dev-eko', 'POST', repo, { op: 'clone' });
    hostApi.createPullRequest.mockRejectedValueOnce(new GitHostError('dup', 'conflict'));
    hostApi.findOpenPullRequest.mockResolvedValueOnce({
      id: '9',
      url: 'https://git.corp/mr/9',
      state: 'open',
      title: 'lama',
    });

    const body = (await (await call('dev-eko', 'POST', repo, { op: 'publish', title: 'Fitur' })).json()) as any;
    expect(body.adopted).toBe(true);
    expect(body.pr).toEqual({ id: '9', url: 'https://git.corp/mr/9', state: 'open' });

    const again = (await (await call('dev-eko', 'POST', repo, { op: 'publish', title: 'Fitur' })).json()) as any;
    expect(again.adopted).toBeUndefined();
  });

  it('a host failure after the push answers { error, code } with its status, not a 500', async () => {
    await call('dev-eko', 'POST', repo, { op: 'clone' });
    hostApi.createPullRequest.mockRejectedValueOnce(new GitHostError('host secret', 'unreachable'));

    const res = await call('dev-eko', 'POST', repo, { op: 'publish', title: 'Fitur' });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Git host unreachable', code: 'host-unreachable' });
  });

  it('refresh-pr by a viewer → 200 and stores the host state; no lease needed', async () => {
    await call('dev-eko', 'POST', repo, { op: 'clone' });
    await call('dev-eko', 'POST', repo, { op: 'publish', title: 'Fitur' });

    const res = await call('vera', 'POST', repo, { op: 'refresh-pr' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).pr.state).toBe('merged');
  });

  const openRequest = async () => {
    await call('dev-eko', 'POST', repo, { op: 'clone' });
    await call('dev-eko', 'POST', repo, { op: 'publish', title: 'Fitur' });
    hostApi.getPullRequest.mockResolvedValue({ id: '7', url: 'https://git.corp/mr/7', state: 'open', title: 't' });
  };
  const failedPipeline = {
    id: '9',
    url: 'https://git.corp/p/9',
    state: 'failed',
    failedJobs: [{ id: '3', name: 'test', stage: 'test' }],
    error: null,
  };

  const viewFor = async (who: string) => (await (await call(who, 'GET', repo)).json()) as object;

  it('refresh-pr answers the view with the pipeline, null when there is none', async () => {
    await openRequest();

    const none = await call('vera', 'POST', repo, { op: 'refresh-pr' });
    expect(await none.json()).toEqual({ ...(await viewFor('vera')), pipeline: null });

    hostApi.getPipelineStatus.mockResolvedValue(failedPipeline);

    const res = await call('vera', 'POST', repo, { op: 'refresh-pr' });
    expect(await res.json()).toEqual({
      ...(await viewFor('vera')),
      pipeline: { state: 'failed', url: 'https://git.corp/p/9', failedJobs: ['test'] },
    });
  });

  it('ci-log answers the view with the failed job logs, no audit row; ci-not-failed → 409', async () => {
    await openRequest();

    const refused = await call('dev-eko', 'POST', repo, { op: 'ci-log' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'The newest pipeline did not fail', code: 'ci-not-failed' });

    hostApi.getPipelineStatus.mockResolvedValue(failedPipeline);
    hostApi.getJobLog.mockResolvedValue('boom');

    const audits = async () => (await kit.db.prepare('SELECT action FROM audit_log').all()).results.length;
    const before = await audits();
    const res = await call('dev-eko', 'POST', repo, { op: 'ci-log' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ...(await viewFor('dev-eko')),
      ciLog: { jobs: [{ name: 'test', stage: 'test', tail: 'boom' }], error: null },
    });
    expect(await audits()).toBe(before);
  });

  it('ci-log: a failed pipeline with nothing to read → 409 ci-no-log', async () => {
    await openRequest();
    hostApi.getPipelineStatus.mockResolvedValue({ ...failedPipeline, failedJobs: [], error: null });

    const res = await call('dev-eko', 'POST', repo, { op: 'ci-log' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'The failed pipeline has no job log to read', code: 'ci-no-log' });
  });

  it('ci-log: business 403; without the lease the same refusal as sync; host untouched', async () => {
    expect((await call('budi', 'POST', repo, { op: 'ci-log' })).status).toBe(403);
    await acquireLease(kit.db, project.id, (await kit.user('dev-eko')).userId, Date.now());

    const sync = await call('dev-fira', 'POST', repo, { op: 'sync' });
    const res = await call('dev-fira', 'POST', repo, { op: 'ci-log' });
    expect([res.status, await res.json()]).toEqual([sync.status, await sync.json()]);
    expect(res.status).toBe(409);
    expect(hostApi.getPipelineStatus).not.toHaveBeenCalled();
  });
});

const call = (s: string | null, m: string, p: string, b?: unknown) => kit.call(s, m, p, b);
