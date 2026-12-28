import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  autoClone,
  cloneReplacing,
  fetchCiLog,
  freshSendBlock,
  loadRepo,
  pipelineState,
  publishRepo,
  repoOp,
  repoState,
  taskResult,
  type RepoView,
} from './client';
import { t } from '~/lib/i18n';
import { runtimeKind } from '~/lib/runtime-adapter/choice';
import { savePoints } from '~/lib/savepoints/client';
import { currentProject, type OpenProject } from '~/lib/stores/project';

const loadTree = vi.hoisted(() => vi.fn(async () => true));
vi.mock('~/lib/stores/workbench', () => ({ workbenchStore: { loadTree } }));

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
const view = { connected: true, git: { initialized: true, merging: false, conflicts: [] } } as unknown as RepoView;

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  repoState.set(null);
  pipelineState.set(null);
  savePoints.set(null);
  runtimeKind.set('remote');
  currentProject.set({ id: 'p1', held: true } as unknown as OpenProject);
});
afterEach(() => vi.unstubAllGlobals());

describe('repo client', () => {
  it('loadRepo without a project sets null and does not fetch', async () => {
    repoState.set(view);
    currentProject.set(undefined);
    await loadRepo();
    expect(repoState.get()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('loadRepo stores the view of the open project', async () => {
    fetchMock.mockReturnValueOnce(json(view));
    await loadRepo();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/projects/p1/repo');
    expect(repoState.get()).toEqual(view);
  });

  it('clears the view of the previous project while the next loads, and when that load fails', async () => {
    fetchMock.mockReturnValueOnce(json(view));
    await loadRepo();
    expect(repoState.get()).toEqual(view);

    currentProject.set({ id: 'p2', held: true } as unknown as OpenProject);

    let settle!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (settle = resolve)));

    const pending = loadRepo();
    expect(repoState.get()).toBeNull();
    settle(new Response(JSON.stringify({ error: 'nope' }), { status: 403 }));
    await pending;
    expect(repoState.get()).toBeNull();
  });

  it('repoOp POSTs the op, stores the view and reloads save points', async () => {
    fetchMock.mockReturnValueOnce(json(view)).mockReturnValueOnce(json({ op: 'log', commits: [] }));
    expect(await repoOp('sync')).toEqual({ ok: true });
    expect(fetchMock.mock.calls[0][0]).toBe('/api/projects/p1/repo');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ op: 'sync' });
    expect(repoState.get()).toEqual(view);
    expect(savePoints.get()).toEqual([]);
  });

  it('publishRepo POSTs title and description', async () => {
    fetchMock.mockReturnValueOnce(json(view)).mockReturnValueOnce(json({ op: 'log', commits: [] }));
    expect(await publishRepo('T', 'D')).toEqual({ ok: true });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ op: 'publish', title: 'T', description: 'D' });
  });

  it("a send that adopted the host's merge request says so; the mark stays out of the stored view", async () => {
    fetchMock
      .mockReturnValueOnce(json({ ...view, adopted: true }))
      .mockReturnValueOnce(json({ op: 'log', commits: [] }));
    expect(await publishRepo('T', 'D')).toEqual({ ok: true, adopted: true });
    expect(repoState.get()).toEqual(view);
  });

  it('a 409 with a code resolves a failure that keeps code and extras', async () => {
    const findings = [{ rule: 'r', file: 'a.env', commit: 'abc' }];
    fetchMock.mockReturnValueOnce(json({ error: 'secrets', code: 'secrets', findings }, 409));

    const result = await repoOp('sync');

    expect(result).toEqual({ ok: false, code: 'secrets', error: 'secrets', extra: { findings } });
    expect(repoState.get()).toBeNull();
  });

  it('a failed op reloads the view, so the buttons match what the op left behind', async () => {
    const left = { ...view, git: { ...view.git!, merging: true, conflicts: ['a.txt'] } } as RepoView;
    fetchMock.mockImplementation((_url: string, init: RequestInit) =>
      init.method === 'POST' ? json({ error: 'x', code: 'conflict' }, 409) : json(left),
    );
    expect(await repoOp('sync')).toMatchObject({ ok: false, code: 'conflict' });
    expect(repoState.get()).toEqual(left);
  });

  it('a failed op whose reload fails too keeps the view it had', async () => {
    fetchMock.mockReturnValueOnce(json(view));
    await loadRepo();
    fetchMock.mockImplementation((_url: string, init: RequestInit) =>
      init.method === 'POST' ? json({ error: 'x', code: 'unavailable' }, 503) : Promise.reject(new TypeError('down')),
    );
    expect(await repoOp('sync')).toMatchObject({ ok: false, code: 'unavailable' });
    expect(repoState.get()).toEqual(view);
  });

  it('a rejected fetch resolves code "other"', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    expect(await repoOp('clone')).toMatchObject({ ok: false, code: 'other', error: 'offline' });
  });

  describe('automatic clone', () => {
    const fresh = {
      connected: true,
      canPublish: true,
      workBranch: null,
      pr: null,
      git: { initialized: false, merging: false, conflicts: [] },
    } as unknown as RepoView;

    const cloned = { ...fresh, workBranch: 'rakit/a/1', git: { ...fresh.git!, initialized: true } } as RepoView;
    const posts = () => fetchMock.mock.calls.filter((c) => c[1]?.method === 'POST').map((c) => JSON.parse(c[1].body));

    it('a connected, not-cloned project held here clones once without a click; the work branch becomes current', async () => {
      currentProject.set({ id: 'c1', held: true, repoPath: 'g/a', workBranch: null } as unknown as OpenProject);
      fetchMock.mockImplementation((url: string, init: RequestInit) =>
        url.includes('/git?') ? json({ commits: [] }) : json(init.method === 'POST' ? cloned : fresh),
      );

      await loadRepo();
      expect(autoClone.get()).toMatchObject({ id: 'c1', running: true });
      await vi.waitFor(() => expect(autoClone.get()).toEqual({ id: 'c1', running: false }));
      expect(posts()).toEqual([{ op: 'clone' }]);
      expect(currentProject.get()?.workBranch).toBe('rakit/a/1');
      expect(loadTree).toHaveBeenCalled();

      // The same project again (a later load, another render): no second clone.
      repoState.set(fresh);
      await loadRepo();
      await new Promise((r) => setTimeout(r, 10));
      expect(posts()).toHaveLength(1);
    });

    it('a failed clone is kept for the section to show', async () => {
      currentProject.set({ id: 'c2', held: true } as unknown as OpenProject);
      fetchMock.mockImplementation((_url: string, init: RequestInit) =>
        init.method === 'POST' ? json({ error: 'x', code: 'auth' }, 409) : json(fresh),
      );
      await loadRepo();
      await vi.waitFor(() => expect(autoClone.get()?.running).toBe(false));
      expect(autoClone.get()?.failure).toMatchObject({ ok: false, code: 'auth' });
    });

    it('a clone asked for by hand, with replace, is not repeated by the automatic one when it fails', async () => {
      currentProject.set({ id: 'c5', held: true } as unknown as OpenProject);
      fetchMock.mockImplementation((_url: string, init: RequestInit) =>
        init.method === 'POST' ? json({ error: 'x', code: 'not-empty' }, 409) : json(fresh),
      );
      expect(await cloneReplacing()).toMatchObject({ ok: false, code: 'not-empty' });
      await new Promise((r) => setTimeout(r, 10));
      expect(posts()).toEqual([{ op: 'clone', replace: true }]);
      expect(repoState.get()).toEqual(fresh);
    });

    it('code taken in another browser: a load brings the work branch and the files, and chat is no longer held back', async () => {
      currentProject.set({ id: 'c6', held: false, repoPath: 'g/a', workBranch: null } as unknown as OpenProject);
      loadTree.mockClear();
      fetchMock.mockImplementation(() => json(cloned));

      expect(await freshSendBlock('build')).not.toBe('repo.chat.blocked');
      expect(currentProject.get()?.workBranch).toBe('rakit/a/1');
      await vi.waitFor(() => expect(loadTree).toHaveBeenCalledTimes(1));
      expect(posts()).toEqual([]);

      // Not blocked by the clone: no request at all.
      fetchMock.mockClear();
      await freshSendBlock('build');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('still not cloned after the fresh look: chat stays blocked, discussing does not ask', async () => {
      currentProject.set({ id: 'c7', held: false, repoPath: 'g/a', workBranch: null } as unknown as OpenProject);
      fetchMock.mockImplementation(() => json(fresh));
      expect(await freshSendBlock('build')).toBe('repo.chat.blocked');
      fetchMock.mockClear();
      expect(await freshSendBlock('discuss')).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('not held here, or a role that cannot publish: no clone', async () => {
      fetchMock.mockImplementation(() => json(fresh));
      currentProject.set({ id: 'c3', held: false } as unknown as OpenProject);
      await loadRepo();
      fetchMock.mockImplementation(() => json({ ...fresh, canPublish: false }));
      currentProject.set({ id: 'c4', held: true } as unknown as OpenProject);
      await loadRepo();
      await new Promise((r) => setTimeout(r, 10));
      expect(posts()).toEqual([]);
    });

    it('a project that had its code (a work branch) is never cloned by itself: its files come back from its snapshot', async () => {
      fetchMock.mockImplementation(() => json({ ...fresh, workBranch: 'rakit/a/1' }));
      currentProject.set({ id: 'c8', held: true, repoPath: 'g/a', workBranch: 'rakit/a/1' } as unknown as OpenProject);
      await loadRepo();
      await new Promise((r) => setTimeout(r, 10));
      expect(posts()).toEqual([]);
    });
  });

  it('an open merge request is refreshed once when its view is loaded', async () => {
    currentProject.set({ id: 'r1', held: false } as unknown as OpenProject);

    const open = { ...view, pr: { id: '7', url: 'u', state: 'open' } };
    fetchMock.mockImplementation((url: string, init: RequestInit) =>
      url.includes('/git?')
        ? json({ commits: [] })
        : json(init.method === 'POST' ? { ...open, pr: { ...open.pr, state: 'merged' } } : open),
    );

    await loadRepo();
    await vi.waitFor(() => expect(repoState.get()?.pr?.state).toBe('merged'));
    await loadRepo();
    await new Promise((r) => setTimeout(r, 10));

    const posts = fetchMock.mock.calls.filter((c) => c[1]?.method === 'POST').map((c) => JSON.parse(c[1].body));
    expect(posts).toEqual([{ op: 'refresh-pr' }]);
  });

  it('an answer for a project that is no longer open is not stored', async () => {
    let settle!: (r: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (settle = resolve)));

    const pending = repoOp('sync');
    currentProject.set({ id: 'p2', held: true } as unknown as OpenProject);
    settle(new Response(JSON.stringify(view)));
    expect(await pending).toEqual({ ok: true });
    expect(repoState.get()).toBeNull();
  });

  describe('pipeline and CI log', () => {
    const pipeline = { state: 'failed', url: 'https://git.corp/p/9', failedJobs: ['test'] };
    const ciLog = { jobs: [{ name: 'test', stage: 'test', tail: 'boom' }], error: null };
    const answer = (body: unknown) => fetchMock.mockImplementation(() => json(body));

    it('refresh-pr keeps the pipeline for the project, out of the view; other ops keep it, a send drops it', async () => {
      answer({ ...view, pipeline });
      await repoOp('refresh-pr');
      expect(repoState.get()).toEqual(view);
      expect(pipelineState.get()).toEqual({ projectId: 'p1', pipeline });

      answer(view);
      await repoOp('sync');
      expect(pipelineState.get()).toEqual({ projectId: 'p1', pipeline });
      await publishRepo('T', 'D');
      expect(pipelineState.get()).toBeNull();
    });

    it('another project drops it, and its open request is read again on return', async () => {
      const open = { ...view, pr: { id: '7', url: 'u', state: 'open' } };
      const posts = () => fetchMock.mock.calls.filter((c) => c[1]?.method === 'POST');
      fetchMock.mockImplementation((url: string, init: RequestInit) =>
        url.includes('/git?') ? json({ commits: [] }) : json(init.method === 'POST' ? { ...open, pipeline } : open),
      );
      currentProject.set({ id: 'ci1', held: false } as unknown as OpenProject);
      await loadRepo();
      await vi.waitFor(() => expect(pipelineState.get()).toEqual({ projectId: 'ci1', pipeline }));

      currentProject.set({ id: 'ci2', held: false } as unknown as OpenProject);
      fetchMock.mockReturnValueOnce(json(view));
      await loadRepo();
      expect(pipelineState.get()).toBeNull();

      currentProject.set({ id: 'ci1', held: false } as unknown as OpenProject);
      await loadRepo();
      await vi.waitFor(() => expect(posts()).toHaveLength(2));
      await vi.waitFor(() => expect(pipelineState.get()).toEqual({ projectId: 'ci1', pipeline }));
    });

    it('fetchCiLog returns the log, which stays out of the view', async () => {
      answer({ ...view, ciLog });
      expect(await fetchCiLog()).toEqual({ ok: true, log: ciLog });
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ op: 'ci-log' });
      expect(repoState.get()).toEqual(view);
    });

    it('fetchCiLog passes a refusal on', async () => {
      answer(view);
      fetchMock.mockReturnValueOnce(json({ error: 'The newest pipeline did not fail', code: 'ci-not-failed' }, 409));
      expect(await fetchCiLog()).toMatchObject({ ok: false, code: 'ci-not-failed' });
    });

    it('fetchCiLog gives no log once another project is open', async () => {
      let settle!: (r: Response) => void;
      fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => (settle = resolve)));

      const pending = fetchCiLog();
      currentProject.set({ id: 'p2', held: true } as unknown as OpenProject);
      settle(new Response(JSON.stringify({ ...view, ciLog })));
      expect(await pending).toMatchObject({ ok: false, code: 'other' });
    });

    it('taskResult turns an agent task into an op result', () => {
      expect(taskResult({ sent: true })).toEqual({ ok: true });
      expect(taskResult({ sent: false, reason: 'blocked', blockKey: 'project.readonly.send' })).toEqual({
        ok: false,
        code: 'task-blocked',
        error: t('project.readonly.send'),
        extra: {},
      });
      expect(taskResult({ sent: false, reason: 'draft' })).toMatchObject({ ok: false, code: 'task-draft' });
    });
  });
});
