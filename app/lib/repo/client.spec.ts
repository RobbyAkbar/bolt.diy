import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadRepo, publishRepo, repoOp, repoState, type RepoView } from './client';
import { runtimeKind } from '~/lib/runtime-adapter/choice';
import { savePoints } from '~/lib/savepoints/client';
import { currentProject, type OpenProject } from '~/lib/stores/project';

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
});
