import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoClone, loadRepo, publishRepo, repoOp, repoState, type RepoView } from './client';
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

  it('a 409 with a code resolves a failure that keeps code and extras', async () => {
    const findings = [{ rule: 'r', file: 'a.env', commit: 'abc' }];
    fetchMock.mockReturnValueOnce(json({ error: 'secrets', code: 'secrets', findings }, 409));

    const result = await repoOp('sync');

    expect(result).toEqual({ ok: false, code: 'secrets', error: 'secrets', extra: { findings } });
    expect(repoState.get()).toBeNull();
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
});
