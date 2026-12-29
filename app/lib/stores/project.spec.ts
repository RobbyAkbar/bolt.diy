import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ error: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock('react-toastify', () => ({ toast }));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const view = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  slug: 'p1',
  name: 'P',
  description: null,
  sandboxId: 's',
  role: 'editor',
  lease: null,
  archivedAt: null,
  updatedAt: '2026-12-15T00:00:00.000Z',
  ...over,
});

let projectAnswer: Record<string, unknown>;
let leaseAnswer: unknown;
let leaseFails: boolean;
let leaseStatus: number;

const fetchMock = vi.fn();

const posted = (url: string) =>
  fetchMock.mock.calls.filter(([u]) => u === url).map(([, init]) => JSON.parse((init as RequestInit).body as string));

// The module of the running test: its window/document listeners are removed afterwards.
let loaded: typeof import('./project') | undefined;

async function load() {
  vi.resetModules();

  const project = await import('./project');
  loaded = project;

  const { sessionStore } = await import('./session');
  const { page } = await import('~/lib/runtime-adapter/choice');
  sessionStore.set({ status: 'ready', me: { userId: 'me', name: 'Me' } as any });
  vi.spyOn(page, 'reload').mockImplementation(() => undefined);

  return { ...project, page };
}

beforeEach(() => {
  vi.useFakeTimers();
  projectAnswer = view();
  leaseAnswer = { held: true, lease: { userId: 'me', name: 'Me', expiresAt: 'x' } };
  leaseFails = false;
  leaseStatus = 200;
  Object.values(toast).forEach((fn) => fn.mockReset());
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/lease')) {
      if (leaseFails) {
        throw new Error('offline');
      }

      return leaseStatus === 200 ? json(leaseAnswer) : json({ error: 'busy' }, leaseStatus);
    }

    return json(projectAnswer);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  loaded?.leaveProject();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('project session', () => {
  it('an editor entering a project with no lease acquires it and holds it', async () => {
    const { enterProject } = await load();
    const p = await enterProject('p1');

    expect(p.held).toBe(true);
    expect(posted('/api/projects/p1/lease')).toEqual([{ action: 'acquire' }]);
  });

  it('a viewer never tries to acquire; entering the same project twice is one GET', async () => {
    projectAnswer = view({ role: 'viewer' });

    const { enterProject, currentProject } = await load();
    const [a, b] = await Promise.all([enterProject('p1'), enterProject('p1')]);
    await enterProject('p1');

    expect(a).toBe(b);
    expect(a.held).toBe(false);
    expect(currentProject.get()!.id).toBe('p1');
    expect(posted('/api/projects/p1/lease')).toEqual([]);
    expect(fetchMock.mock.calls.filter(([u]) => u === '/api/projects/p1')).toHaveLength(1);
  });

  it('a lease held by someone else is not acquired', async () => {
    projectAnswer = view({ lease: { userId: 'b', name: 'Budi', expiresAt: 'x' } });

    const { enterProject } = await load();
    const p = await enterProject('p1');

    expect(p.held).toBe(false);
    expect(posted('/api/projects/p1/lease')).toEqual([]);
  });

  it('heartbeats every 60 seconds; a lost lease warns and reloads', async () => {
    const { enterProject, currentProject, page } = await load();
    await enterProject('p1');

    leaseAnswer = { held: false, lease: { userId: 'b', name: 'Budi', expiresAt: 'x' } };
    await vi.advanceTimersByTimeAsync(59_000);
    expect(posted('/api/projects/p1/lease')).toEqual([{ action: 'acquire' }]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(posted('/api/projects/p1/lease')).toEqual([{ action: 'acquire' }, { action: 'heartbeat' }]);
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.warning.mock.calls[0][0]).toContain('Budi');
    expect(page.reload).toHaveBeenCalledTimes(1);
    expect(currentProject.get()!.held).toBe(false);
    expect(currentProject.get()!.lease!.name).toBe('Budi');
  });

  it('a failed heartbeat leaves the state alone', async () => {
    const { enterProject, currentProject, page } = await load();
    await enterProject('p1');

    leaseFails = true;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(currentProject.get()!.held).toBe(true);
    expect(page.reload).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('a holder whose last confirmed heartbeat is older than the lease TTL stops writing', async () => {
    const { enterProject, sendBlock, holdsLease } = await load();
    await enterProject('p1');
    expect(holdsLease()).toBe(true);

    // The tab sleeps: timers do not run, then the clock jumps past the TTL with the network still down.
    leaseFails = true;
    vi.setSystemTime(Date.now() + 181_000);

    expect(holdsLease()).toBe(false);
    expect(sendBlock('build')).toBe('project.readonly.send');
  });

  it('becoming visible again or coming back online heartbeats at once', async () => {
    const { enterProject } = await load();
    await enterProject('p1');

    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(posted('/api/projects/p1/lease')).toEqual([{ action: 'acquire' }, { action: 'heartbeat' }]);

    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(posted('/api/projects/p1/lease')).toHaveLength(3);
  });

  it('a heartbeat refused with 403 (member removed, project archived) means the lease is not held', async () => {
    const { enterProject, currentProject, holdsLease, sendBlock } = await load();
    await enterProject('p1');

    leaseStatus = 403;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(currentProject.get()!.held).toBe(false);
    expect(holdsLease()).toBe(false);
    expect(sendBlock('build')).toBe('project.readonly.send');
  });

  it('regaining the lease after losing it reloads the workspace before any write is allowed', async () => {
    const { enterProject, holdsLease, sendBlock, page } = await load();
    await enterProject('p1');

    leaseFails = true;
    vi.setSystemTime(Date.now() + 181_000);
    leaseFails = false;

    // The server still (or again) has this user as holder; the files on this page may be older than the workspace.
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);

    expect(page.reload).toHaveBeenCalledTimes(1);
    expect(holdsLease()).toBe(false);
    expect(sendBlock('build')).toBe('project.readonly.send');
  });

  it('entering another project stops the old heartbeat; leaveProject stops it too', async () => {
    const { enterProject, leaveProject, currentProject } = await load();
    await enterProject('p1');
    projectAnswer = view({ id: 'p2' });
    await enterProject('p2');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(posted('/api/projects/p1/lease')).toEqual([{ action: 'acquire' }]);
    expect(posted('/api/projects/p2/lease')).toEqual([{ action: 'acquire' }, { action: 'heartbeat' }]);

    leaveProject();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(posted('/api/projects/p2/lease')).toHaveLength(2);
    expect(currentProject.get()).toBeUndefined();
  });

  it('sendBlock', async () => {
    const { enterProject, sendBlock, threadAuthorId, currentProject, leaveProject } = await load();
    await enterProject('p1', 'orang-lain');
    expect(sendBlock('discuss')).toBe('project.thread.notAuthor');

    threadAuthorId.set(undefined);
    currentProject.set({ ...currentProject.get()!, held: false });
    expect(sendBlock('build')).toBe('project.readonly.send');
    expect(sendBlock('discuss')).toBeNull();

    leaveProject();
    expect(sendBlock('build')).toBeNull();
  });

  it('sendBlock: a repository project waits for its code (no work branch yet)', async () => {
    const { enterProject, sendBlock, currentProject } = await load();
    await enterProject('p1');
    currentProject.set({ ...currentProject.get()!, repoPath: 'g/a', workBranch: null });

    const { runtimeKind } = await import('~/lib/runtime-adapter/choice');

    // No sandbox opens on a WebContainer page, so waiting for the clone would never help: that comes first.
    expect(sendBlock('build')).toBe('repo.chat.webcontainer');
    runtimeKind.set('remote');

    expect(sendBlock('build')).toBe('repo.chat.blocked');
    expect(sendBlock('interview')).toBe('repo.chat.blocked');

    // Discussing writes nothing to the workspace.
    expect(sendBlock('discuss')).toBeNull();

    currentProject.set({ ...currentProject.get()!, workBranch: 'rakit/a/1' });

    expect(sendBlock('build')).toBeNull();

    // The code is in the sandbox only: a page on WebContainer may discuss, not build.
    runtimeKind.set('webcontainer');
    expect(sendBlock('build')).toBe('repo.chat.webcontainer');
    expect(sendBlock('discuss')).toBeNull();
  });

  it('sendBlock: a project waits for its template (no templateSha yet); discuss does not', async () => {
    const { enterProject, sendBlock, currentProject } = await load();
    await enterProject('p1');
    currentProject.set({ ...currentProject.get()!, templateId: 't1', templateSha: null });

    expect(sendBlock('build')).toBe('template.chat.blocked');
    expect(sendBlock('discuss')).toBeNull();

    currentProject.set({ ...currentProject.get()!, templateSha: 'abc' });
    expect(sendBlock('build')).toBeNull();
  });

  it('sendBlock: an interview needs the lease like a build; discuss does not', async () => {
    const { enterProject, sendBlock, currentProject } = await load();
    await enterProject('p1');
    currentProject.set({ ...currentProject.get()!, held: false });

    expect(sendBlock('interview')).toBe('project.readonly.send');
    expect(sendBlock('discuss')).toBeNull();
  });

  it('startEditing acquires and reloads; a refusal toasts the holder and does not reload', async () => {
    const { enterProject, startEditing, page } = await load();
    await enterProject('p1');
    await startEditing();
    expect(posted('/api/projects/p1/lease').at(-1)).toEqual({ action: 'acquire' });
    expect(page.reload).toHaveBeenCalledTimes(1);

    leaseAnswer = { held: false, lease: { userId: 'b', name: 'Budi', expiresAt: 'x' } };
    await startEditing();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error.mock.calls[0][0]).toContain('Budi');
    expect(page.reload).toHaveBeenCalledTimes(1);

    leaseStatus = 409;
    await startEditing();
    expect(toast.error).toHaveBeenCalledTimes(2);
    expect(page.reload).toHaveBeenCalledTimes(1);
  });

  it('takeOver posts takeover and reloads', async () => {
    const { enterProject, takeOver, page } = await load();
    await enterProject('p1');
    await takeOver();

    expect(posted('/api/projects/p1/lease').at(-1)).toEqual({ action: 'takeover' });
    expect(page.reload).toHaveBeenCalledTimes(1);
  });
});
