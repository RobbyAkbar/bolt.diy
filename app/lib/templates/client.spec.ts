import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  log: [] as string[],
  remote: { sandboxId: vi.fn() },
  container: {} as { remote?: unknown },
  createProject: vi.fn(),
  enterProject: vi.fn(),
  settleWorkspace: vi.fn(async () => undefined),
  loadSavePoints: vi.fn(async () => undefined),
  loadTree: vi.fn(async () => true),
}));

vi.mock('~/lib/runtime-adapter', () => ({ runtime: Promise.resolve(mocks.container) }));
vi.mock('~/lib/stores/workbench', () => ({ workbenchStore: { loadTree: mocks.loadTree } }));
vi.mock('~/lib/persistence/projectWorkspace', () => ({ settleWorkspace: mocks.settleWorkspace }));
vi.mock('~/lib/savepoints/client', () => ({ loadSavePoints: mocks.loadSavePoints }));
vi.mock('~/lib/persistence/serverProjects', () => ({ createProject: mocks.createProject }));
vi.mock('~/lib/stores/project', async () => {
  const { atom } = await import('nanostores');
  const currentProject = atom<any>(undefined);

  return {
    currentProject,
    enterProject: mocks.enterProject,
    holdsLease: () => Boolean(currentProject.get()?.held),
  };
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetchMock = vi.fn();

const view = (state: string, over: Record<string, unknown> = {}) => ({
  template: { id: 't1', slug: 'web', name: 'Web' },
  state,
  protectedPaths: [],
  ...over,
});

let postAnswer: () => Response;
let views: unknown[];

async function load() {
  vi.resetModules();

  const client = await import('./client');
  const { currentProject } = await import('~/lib/stores/project');

  return { ...client, currentProject };
}

const open = { id: 'p1', held: true };
const input = { templateId: 't1', projectName: 'Toko' };

/** Runs a call to its end across the 2 s waits between polls. */
async function finish<T>(promise: Promise<T>) {
  await vi.advanceTimersByTimeAsync(10_000);
  return promise;
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.log.length = 0;
  Object.values(mocks).forEach((mock) => vi.isMockFunction(mock) && mock.mockClear());
  mocks.container.remote = mocks.remote;
  mocks.remote.sandboxId.mockReset().mockImplementation(async () => {
    mocks.log.push('sandbox');
    return 's1';
  });
  postAnswer = () => json(view('running', { step: 'check' }));
  views = [view('applied', { sha: 'abc', protectedPaths: ['src/core'] })];
  fetchMock.mockReset().mockImplementation(async (url: string, init: RequestInit) => {
    if (init.method === 'POST') {
      mocks.log.push(`POST ${url}`);
      return postAnswer();
    }

    return json(views.length > 1 ? views.shift() : views[0]);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const posts = () => fetchMock.mock.calls.filter(([, init]) => init.method === 'POST');

describe('templates client', () => {
  it('with no open project: creates it, enters it, opens the sandbox, then posts init', async () => {
    const { applyTemplate, currentProject } = await load();

    mocks.createProject.mockImplementation(async (name: string) => {
      mocks.log.push(`create ${name}`);
      return { id: 'p1' };
    });
    mocks.enterProject.mockImplementation(async (id: string) => {
      mocks.log.push(`enter ${id}`);
      currentProject.set({ ...open } as any);

      return currentProject.get();
    });

    expect(await finish(applyTemplate({ ...input, variables: { app: 'x' } }))).toEqual({ ok: true });
    expect(mocks.log).toEqual(['create Toko', 'enter p1', 'sandbox', 'POST /api/projects/p1/template']);
    expect(JSON.parse(posts()[0][1].body)).toEqual({
      op: 'init',
      templateId: 't1',
      projectName: 'Toko',
      variables: { app: 'x' },
    });
  });

  it('a project that is not held is refused before anything is sent', async () => {
    const { applyTemplate, currentProject } = await load();
    currentProject.set({ ...open, held: false } as any);

    expect(await applyTemplate(input)).toMatchObject({ ok: false, code: 'not-held' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a failure without a failed view of the server is still shown in the open project', async () => {
    const { applyTemplate, templateState, currentProject } = await load();
    currentProject.set({ ...open, held: false } as any);
    await applyTemplate(input);
    expect(templateState.get()).toMatchObject({
      projectId: 'p1',
      view: { state: 'failed', failure: { code: 'not-held' } },
    });

    currentProject.set({ ...open } as any);
    mocks.remote.sandboxId.mockRejectedValueOnce(new Error('mati'));
    await applyTemplate(input);
    expect(templateState.get()!.view.failure).toEqual({ code: 'other', error: 'mati' });

    views = [view('none', { template: null })];
    await finish(applyTemplate(input));
    expect(templateState.get()!.view).toMatchObject({ state: 'failed', failure: { code: 'interrupted' } });
  });

  it('follows the views to applied, then reloads the workspace once', async () => {
    const { applyTemplate, templateState, currentProject, protectedPaths } = await load();
    currentProject.set({ ...open } as any);
    views = [
      view('running', { step: 'fetch' }),
      view('running', { step: 'setup' }),
      view('applied', { sha: 'abc', protectedPaths: ['src/core'] }),
    ];

    const seen: string[] = [];
    templateState.listen((s) => s && seen.push(s.view.step ?? s.view.state));

    const result = applyTemplate(input);
    await vi.advanceTimersByTimeAsync(100);
    expect(protectedPaths()).toEqual([]);

    expect(await finish(result)).toEqual({ ok: true });
    expect(seen).toEqual(['check', 'fetch', 'setup', 'applied']);
    expect(mocks.loadTree).toHaveBeenCalledTimes(1);
    expect(mocks.settleWorkspace).toHaveBeenCalledTimes(1);
    expect(mocks.loadSavePoints).toHaveBeenCalledTimes(1);
    expect(currentProject.get()).toMatchObject({ templateId: 't1', templateSha: 'abc' });
    expect(protectedPaths()).toEqual(['src/core']);
  });

  it('a refused init keeps the project without a template and shows the failure', async () => {
    const { applyTemplate, templateState, currentProject } = await load();
    currentProject.set({ ...open } as any);
    postAnswer = () => json({ error: 'x', code: 'not-running' }, 409);

    expect(await applyTemplate(input)).toEqual({ ok: false, code: 'not-running', error: 'x' });
    expect(currentProject.get()!.templateId).toBeNull();
    expect(templateState.get()).toEqual({
      projectId: 'p1',
      view: { template: null, state: 'failed', failure: { code: 'not-running', error: 'x' }, protectedPaths: [] },
    });
  });

  it('a failed view stays on screen and releases the project', async () => {
    const { applyTemplate, loadTemplateView, templateState, currentProject } = await load();
    currentProject.set({ ...open } as any);

    const failed = view('failed', { failure: { code: 'not-empty', error: 'isi', detail: 'd' } });
    views = [failed, view('none', { template: null })];

    expect(await finish(applyTemplate(input))).toEqual({ ok: false, code: 'not-empty', error: 'isi', detail: 'd' });
    expect(currentProject.get()!.templateId).toBeNull();

    await finish(loadTemplateView());
    expect(templateState.get()!.view).toEqual(failed);

    currentProject.set({ id: 'p2', held: true } as any);
    expect(templateState.get()).toBeNull();
  });

  it('a setup found by loadTemplateView alone (page reload) also completes the project', async () => {
    const { loadTemplateView, currentProject } = await load();
    currentProject.set({ ...open, templateId: 't1', templateSha: null } as any);
    views = [view('running'), view('applied', { sha: 'abc' })];

    await finish(loadTemplateView());
    expect(currentProject.get()).toMatchObject({ templateSha: 'abc' });
    expect(mocks.loadTree).toHaveBeenCalledTimes(1);
  });

  it('a change of project stops the polling', async () => {
    const { applyTemplate, currentProject } = await load();
    currentProject.set({ ...open } as any);
    views = [view('running', { step: 'setup' })];

    const result = applyTemplate(input);
    await vi.advanceTimersByTimeAsync(3_000);
    currentProject.set({ id: 'p2', held: true } as any);

    expect(await finish(result)).toMatchObject({ ok: false, code: 'left' });

    const asked = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock.mock.calls.length).toBe(asked);
  });

  it('loadTemplateView during applyTemplate leaves one poll, and the setup finishes once', async () => {
    const { applyTemplate, loadTemplateView, currentProject } = await load();
    currentProject.set({ ...open } as any);
    views = [view('running'), view('running'), view('applied', { sha: 'abc' })];

    const result = applyTemplate(input);
    await vi.advanceTimersByTimeAsync(100);

    const again = loadTemplateView();

    expect(await finish(result)).toEqual({ ok: true });
    await again;
    expect(mocks.loadTree).toHaveBeenCalledTimes(1);
  });

  it('WebContainer has no sandbox to put a template in', async () => {
    const { applyTemplate, currentProject } = await load();
    currentProject.set({ ...open } as any);
    mocks.container.remote = undefined;

    expect(await applyTemplate(input)).toMatchObject({ ok: false, code: 'webcontainer' });
    currentProject.set(undefined);
    expect(await applyTemplate(input)).toMatchObject({ ok: false, code: 'webcontainer' });
    expect(mocks.createProject).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('retryTemplate repeats the last input with replace, only for the same project', async () => {
    const { applyTemplate, retryTemplate, currentProject } = await load();
    currentProject.set({ ...open } as any);

    expect(await retryTemplate()).toEqual({ ok: false, code: 'left', error: '' });

    postAnswer = () => json({ error: 'x', code: 'not-empty' }, 409);
    await applyTemplate(input);
    await retryTemplate();
    expect(JSON.parse(posts()[0][1].body)).toEqual({ op: 'init', templateId: 't1', projectName: 'Toko' });
    expect(JSON.parse(posts()[1][1].body)).toEqual({
      op: 'init',
      templateId: 't1',
      projectName: 'Toko',
      replace: true,
    });

    currentProject.set({ id: 'p2', held: true } as any);
    expect(await retryTemplate()).toMatchObject({ ok: false, code: 'left' });
    expect(posts()).toHaveLength(2);
  });

  it('a lost POST answer is checked: a running job is followed to the end', async () => {
    const { applyTemplate, currentProject } = await load();
    currentProject.set({ ...open } as any);

    postAnswer = () => {
      throw new TypeError('down');
    };
    views = [view('running'), view('applied', { sha: 'abc' })];

    expect(await finish(applyTemplate(input))).toEqual({ ok: true });
    expect(currentProject.get()).toMatchObject({ templateId: 't1', templateSha: 'abc' });
  });

  it('a lost POST answer with no job on the server shows the POST error', async () => {
    const { applyTemplate, templateState, currentProject } = await load();
    currentProject.set({ ...open } as any);

    postAnswer = () => {
      throw new TypeError('down');
    };
    views = [view('none', { template: null })];

    expect(await finish(applyTemplate(input))).toEqual({ ok: false, code: 'other', error: 'down' });
    expect(currentProject.get()!.templateId).toBeNull();
    expect(templateState.get()!.view).toMatchObject({ state: 'failed', failure: { code: 'other', error: 'down' } });
  });

  it('the chat is blocked while the start is pending, even if a view is asked then', async () => {
    const { applyTemplate, loadTemplateView, currentProject } = await load();
    const real = await vi.importActual<typeof import('~/lib/stores/project')>('~/lib/stores/project');
    currentProject.set({ ...open } as any);
    views = [view('none', { template: null })];

    let answer!: (response: Response) => void;
    postAnswer = () => new Promise<Response>((resolve) => (answer = resolve)) as unknown as Response;

    const result = applyTemplate(input);
    await vi.advanceTimersByTimeAsync(0);
    await finish(loadTemplateView());

    expect(currentProject.get()!.templateId).toBe('t1');
    real.currentProject.set(currentProject.get());
    expect(real.sendBlock('build')).toBe('template.chat.blocked');

    answer(json({ error: 'x', code: 'not-running' }, 409));
    await finish(result);
    expect(currentProject.get()!.templateId).toBeNull();
  });

  it('retryTemplate after a reload uses the kept failed view', async () => {
    const { loadTemplateView, retryTemplate, currentProject } = await load();
    currentProject.set({ ...open, name: 'Toko', templateId: 't1' } as any);
    views = [view('failed', { failure: { code: 'not-empty', error: 'isi' } })];
    await finish(loadTemplateView());

    views = [view('applied', { sha: 'abc' })];
    expect(await finish(retryTemplate())).toEqual({ ok: true });
    expect(JSON.parse(posts()[0][1].body)).toEqual({ op: 'init', templateId: 't1', replace: true });
  });

  it('a refused variable keeps its key', async () => {
    const { applyTemplate, templateState, currentProject } = await load();
    currentProject.set({ ...open } as any);
    postAnswer = () => json({ error: 'x', code: 'bad-variable', key: 'app' }, 400);

    expect(await applyTemplate(input)).toEqual({ ok: false, code: 'bad-variable', error: 'x', key: 'app' });
    expect(templateState.get()!.view.failure).toEqual({ code: 'bad-variable', error: 'x', key: 'app' });
  });

  it('loadCatalog asks once per page load; a failing request gives [] and is asked again', async () => {
    const first = await load();
    fetchMock.mockResolvedValueOnce(json({ templates: [{ id: 't1' }] }));
    expect(await first.loadCatalog()).toEqual([{ id: 't1' }]);
    expect(await first.loadCatalog()).toEqual([{ id: 't1' }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const second = await load();
    fetchMock.mockRejectedValueOnce(new TypeError('down'));
    expect(await second.loadCatalog()).toEqual([]);
    fetchMock.mockResolvedValueOnce(json({ templates: [{ id: 't1' }] }));
    expect(await second.loadCatalog()).toEqual([{ id: 't1' }]);
  });

  it('suggestTemplate posts the text', async () => {
    const { suggestTemplate } = await load();
    postAnswer = () => json({ suggestion: null, count: 3 });

    expect(await suggestTemplate('toko')).toEqual({ suggestion: null, count: 3 });
    expect(JSON.parse(posts()[0][1].body)).toEqual({ text: 'toko' });
  });
});
