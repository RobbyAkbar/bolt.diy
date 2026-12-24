import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { autoSavePoint, loadSavePoints, restoreSavePoint, savePoint, savePoints } from './client';
import { runtimeKind } from '~/lib/runtime-adapter/choice';
import { currentProject, type OpenProject } from '~/lib/stores/project';

const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
const open = (held: boolean) => currentProject.set({ id: 'p1', held } as unknown as OpenProject);
const passing = [{ type: 'tool-agent_complete', state: 'output-available', output: { completed: true } }];
const commits = [{ sha: 'a', subject: 's', authorName: 'n', at: '2026-01-01T00:00:00Z' }];

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  savePoints.set(null);
  runtimeKind.set('remote');
  currentProject.set(undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe('save point client', () => {
  it('sets [] without fetching when no project is open', async () => {
    await loadSavePoints();
    expect(savePoints.get()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces the code of a refused save', async () => {
    open(true);
    fetchMock.mockReturnValueOnce(json({ error: 'merge in progress', code: 'merging' }, 409));
    await expect(savePoint()).rejects.toMatchObject({ status: 409, code: 'merging' });
  });

  it('sets [] without fetching when not on Remote', async () => {
    open(true);
    runtimeKind.set('webcontainer');
    await loadSavePoints();
    expect(savePoints.get()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('loads the log of the open project', async () => {
    open(true);
    fetchMock.mockReturnValueOnce(json({ op: 'log', commits }));
    await loadSavePoints();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/projects/p1/git?op=log');
    expect(savePoints.get()).toEqual(commits);
  });

  it('savePoint posts a manual commit, returns committed and reloads', async () => {
    open(true);
    fetchMock.mockReturnValueOnce(json({ op: 'commit', committed: true, head: 'a' }));
    fetchMock.mockReturnValueOnce(json({ op: 'log', commits }));
    await expect(savePoint('x')).resolves.toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ op: 'commit', message: 'x', reason: 'manual' });
    expect(savePoints.get()).toEqual(commits);
  });

  it('savePoint still resolves when the reload afterwards fails', async () => {
    open(true);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fetchMock.mockReturnValueOnce(json({ op: 'commit', committed: true, head: 'a' }));
    fetchMock.mockReturnValueOnce(json({ error: 'Runtime unavailable' }, 503));
    await expect(savePoint('x')).resolves.toBe(true);
  });

  it('autoSavePoint neither fetches nor warns when held but not on Remote', async () => {
    open(true);
    runtimeKind.set('webcontainer');

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await autoSavePoint(passing);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('restoreSavePoint posts the sha, returns restored and reloads', async () => {
    open(true);
    fetchMock.mockReturnValueOnce(json({ op: 'restore', restored: true, head: 'a' }));
    fetchMock.mockReturnValueOnce(json({ op: 'log', commits }));
    await expect(restoreSavePoint('a')).resolves.toBe(true);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ op: 'restore', sha: 'a' });
    expect(savePoints.get()).toEqual(commits);
  });

  it('autoSavePoint commits after a passing agent_complete when held on Remote', async () => {
    open(true);
    fetchMock.mockReturnValue(json({ op: 'commit', committed: true, head: 'a' }));
    await autoSavePoint(passing);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ op: 'commit', reason: 'agent' });
  });

  it.each([
    ['no agent_complete', true, 'remote', []],
    ['a failing agent_complete', true, 'remote', [{ type: 'tool-agent_complete', output: { completed: false } }]],
    ['not held', false, 'remote', passing],
    ['not remote', true, 'webcontainer', passing],
    ['undefined parts', true, 'remote', undefined],
  ] as const)('autoSavePoint does not fetch with %s', async (_n, held, kind, parts) => {
    open(held);
    runtimeKind.set(kind);
    await autoSavePoint(parts as unknown[] | undefined);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('autoSavePoint swallows a failing fetch', async () => {
    open(true);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    fetchMock.mockRejectedValue(new Error('down'));
    await expect(autoSavePoint(passing)).resolves.toBeUndefined();
  });
});
