import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LearnRepo, PipelineLine, ResolveWithAi, type Run } from './RepoAi';
import { RepoSection } from './RepoSection';
import { chatTier } from '~/lib/agent-tasks/client';
import { t } from '~/lib/i18n';
import { pipelineState, repoState, type PipelineView, type RepoOpResult, type RepoView } from '~/lib/repo/client';
import { currentProject, type OpenProject } from '~/lib/stores/project';
import { sessionStore, type Me } from '~/lib/stores/session';
import { workbenchStore } from '~/lib/stores/workbench';
import { WORK_DIR } from '~/utils/constants';

const mocks = vi.hoisted(() => ({ ciLog: vi.fn(), task: vi.fn(), scaffold: vi.fn() }));

vi.mock('~/lib/stores/workbench', async () => {
  const { map } = await import('nanostores');

  return {
    workbenchStore: {
      files: map({}),
      saveAllFiles: vi.fn(async () => undefined),
      loadTree: vi.fn(async () => true),
    },
  };
});
vi.mock('~/lib/agent-tasks/rakit-scaffold', () => ({ scaffoldRakit: mocks.scaffold }));
vi.mock('~/lib/repo/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/repo/client')>()),
  loadRepo: vi.fn(async () => undefined),
  fetchCiLog: mocks.ciLog,
}));
vi.mock('~/lib/agent-tasks/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/agent-tasks/client')>()),
  runAgentTask: mocks.task,
}));

const failed: PipelineView = { state: 'failed', url: 'https://git.corp/p/9', failedJobs: ['test'] };
const log = { jobs: [{ name: 'test', stage: 'test', tail: 'boom' }], error: null };
const run = vi.fn<Run>(async (_name, action) => (await action()).ok);

const show = (pipeline: PipelineView | null, held = true) => {
  pipelineState.set({ projectId: 'p1', pipeline });
  return render(<PipelineLine held={held} busy={false} run={run} />);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ciLog.mockResolvedValue({ ok: true, log });
  mocks.task.mockReturnValue({ sent: true });
  currentProject.set({ id: 'p1', held: true } as unknown as OpenProject);
  mocks.scaffold.mockResolvedValue([]);
  workbenchStore.files.set({});
  pipelineState.set(null);
  chatTier.set('A');
});
afterEach(cleanup);

describe('PipelineLine', () => {
  it('renders nothing without a pipeline for the open project', () => {
    expect(render(<PipelineLine held busy={false} run={run} />).container).toBeEmptyDOMElement();
    cleanup();
    expect(show(null).container).toBeEmptyDOMElement();
    cleanup();
    currentProject.set({ id: 'p2', held: true } as unknown as OpenProject);
    expect(show(failed).container).toBeEmptyDOMElement();
  });

  it('a passed pipeline: the state and its link, no button', () => {
    show({ state: 'passed', url: 'https://git.corp/p/9', failedJobs: [] });
    expect(screen.getByRole('link', { name: t('repo.ci.passed') })).toHaveProperty('href', 'https://git.corp/p/9');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a failed one names the jobs; the button hands their log to the agent', async () => {
    show(failed);
    screen.getByText(t('repo.ci.failedJobs', { list: 'test' }));
    fireEvent.click(screen.getByRole('button', { name: t('repo.ci.fix') }));
    await waitFor(() => expect(mocks.task).toHaveBeenCalledWith(expect.stringContaining('boom'), 'B'));
    expect(mocks.ciLog).toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith('ci-fix', expect.any(Function), { save: true, done: t('repo.ci.fix.sent') });
  });

  it('a model below tier B: no button, the reason instead', () => {
    chatTier.set('C');
    show(failed);
    expect(screen.queryByRole('button')).toBeNull();
    screen.getByText(t('repo.ci.fix.tierLow'));
  });

  it('a workspace not held here: no button', () => {
    show(failed, false);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(t('repo.ci.fix.tierLow'))).toBeNull();
  });

  it('a refused log is not sent to the agent', async () => {
    mocks.ciLog.mockResolvedValue({ ok: false, code: 'ci-not-failed', error: 'x', extra: {} });
    show(failed);
    fireEvent.click(screen.getByRole('button', { name: t('repo.ci.fix') }));
    await expect(run.mock.results[0].value).resolves.toBe(false);
    expect(mocks.task).not.toHaveBeenCalled();
  });

  it('in the Repository section, under the merge request: a blocked chat says why', async () => {
    mocks.task.mockReturnValue({ sent: false, reason: 'blocked', blockKey: 'project.readonly.send' });
    sessionStore.set({ status: 'ready', me: { role: 'developer' } as Me });
    repoState.set({
      connected: true,
      workBranch: 'rakit/app/1',
      pr: { id: '7', url: 'u', state: 'open' },
      git: { initialized: true, branch: 'rakit/app/1', merging: false, conflicts: [] },
    } as unknown as RepoView);
    pipelineState.set({ projectId: 'p1', pipeline: failed });
    render(<RepoSection />);
    fireEvent.click(screen.getByRole('button', { name: t('repo.ci.fix') }));
    expect((await screen.findByRole('alert')).textContent).toBe(t('project.readonly.send'));
  });

  it('in the Repository section during a merge: the state, no fix button', () => {
    sessionStore.set({ status: 'ready', me: { role: 'developer' } as Me });
    repoState.set({
      connected: true,
      workBranch: 'rakit/app/1',
      pr: { id: '7', url: 'u', state: 'open' },
      git: { initialized: true, branch: 'rakit/app/1', merging: true, conflicts: ['src/a.ts'] },
    } as unknown as RepoView);
    pipelineState.set({ projectId: 'p1', pipeline: failed });
    render(<RepoSection />);
    screen.getByRole('link', { name: t('repo.ci.failed') });
    expect(screen.queryByRole('button', { name: t('repo.ci.fix') })).toBeNull();
  });
});

describe('ResolveWithAi', () => {
  const show = () => render(<ResolveWithAi files={['src/a.ts', 'src/b.ts']} base="main" busy={false} run={run} />);
  const click = () => fireEvent.click(screen.getByRole('button', { name: t('repo.merge.ai') }));

  it('tier B: the button hands the conflicted files to the agent', async () => {
    chatTier.set('B');
    show();
    click();
    await waitFor(() => expect(mocks.task).toHaveBeenCalledWith(expect.stringContaining('src/a.ts\nsrc/b.ts'), 'B'));
    expect(run).toHaveBeenCalledWith('merge-ai', expect.any(Function), { save: true });
    await screen.findByText(t('repo.merge.ai.sent'));
  });

  it('a refused second click takes the old confirmation down', async () => {
    show();
    click();
    await screen.findByText(t('repo.merge.ai.sent'));
    mocks.task.mockReturnValue({ sent: false, reason: 'busy' });
    click();
    await expect(run.mock.results[1].value).resolves.toBe(false);
    expect(screen.queryByText(t('repo.merge.ai.sent'))).toBeNull();
  });

  it('a model below tier B: nothing', () => {
    chatTier.set('C');
    expect(show().container).toBeEmptyDOMElement();
  });

  it('a busy chat comes back as task-busy', async () => {
    mocks.task.mockReturnValue({ sent: false, reason: 'busy' });

    let result: Promise<RepoOpResult> | undefined;
    render(
      <ResolveWithAi
        files={['a.ts']}
        base="main"
        busy={false}
        run={async (_name, action) => (await (result = action())).ok}
      />,
    );
    click();
    await expect(result).resolves.toMatchObject({ ok: false, code: 'task-busy' });
    expect(screen.queryByText(t('repo.merge.ai.sent'))).toBeNull();
  });
});

describe('ResolveWithAi in the Repository section', () => {
  it('the confirmation is visible while the merge is still open', async () => {
    sessionStore.set({ status: 'ready', me: { role: 'developer' } as Me });
    repoState.set({
      connected: true,
      workBranch: 'rakit/app/1',
      pr: null,
      git: { initialized: true, branch: 'rakit/app/1', merging: true, conflicts: ['src/a.ts'] },
    } as unknown as RepoView);
    render(<RepoSection />);
    fireEvent.click(screen.getByRole('button', { name: t('repo.merge.ai') }));
    await screen.findByText(t('repo.merge.ai.sent'));
  });
});

const addOverview = () =>
  workbenchStore.files.setKey(`${WORK_DIR}/.rakit/overview.md`, { type: 'file', content: '', isBinary: false });

describe('LearnRepo', () => {
  const show = () => render(<LearnRepo busy={false} run={run} />);
  const button = (key: 'repo.learn' | 'repo.learn.scaffold') => screen.queryByRole('button', { name: t(key) });

  it.each(['A', null] as const)('tier %s: the button hands the repository to the agent', async (tier) => {
    chatTier.set(tier);
    show();
    screen.getByText(t('repo.learn.hint'));
    expect(button('repo.learn.scaffold')).toBeNull();
    fireEvent.click(button('repo.learn')!);
    await waitFor(() => expect(mocks.task).toHaveBeenCalledWith(expect.stringContaining('.rakit/gates.json'), 'A'));
    expect(run).toHaveBeenCalledWith('learn', expect.any(Function), { save: true, done: t('repo.learn.sent') });
  });

  it('below tier A: a blank frame instead of the agent', async () => {
    chatTier.set('B');
    show();
    screen.getByText(t('repo.learn.scaffold.hint'));
    expect(button('repo.learn')).toBeNull();
    fireEvent.click(button('repo.learn.scaffold')!);
    await expect(run.mock.results[0].value).resolves.toBe(true);
    expect(mocks.scaffold).toHaveBeenCalled();
    expect(mocks.task).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith('scaffold', expect.any(Function), {
      tree: true,
      done: t('repo.learn.scaffolded'),
    });
  });

  it('nothing once the overview exists, also when it appears later', () => {
    const { container } = show();
    act(() => addOverview());
    expect(container).toBeEmptyDOMElement();
    cleanup();
    expect(show().container).toBeEmptyDOMElement();
  });
});

describe('LearnRepo in the Repository section', () => {
  const section = (held = true, workBranch: string | null = 'rakit/app/1', merging = false) => {
    sessionStore.set({ status: 'ready', me: { role: 'developer' } as Me });
    currentProject.set({ id: 'p1', held } as unknown as OpenProject);
    repoState.set({
      connected: true,
      workBranch,
      pr: null,
      git: { initialized: true, branch: 'rakit/app/1', merging, conflicts: [] },
    } as unknown as RepoView);

    return render(<RepoSection />);
  };

  it('only for a held workspace with a work branch and no open merge', () => {
    const hidden: Parameters<typeof section>[] = [[false], [true, null], [true, 'rakit/app/1', true]];

    for (const args of hidden) {
      section(...args);
      expect(screen.queryByText(t('repo.learn.hint'))).toBeNull();
      cleanup();
    }

    section();
    screen.getByText(t('repo.learn.hint'));
  });

  it('a frame that cannot be written is shown as an error', async () => {
    chatTier.set('B');
    mocks.scaffold.mockRejectedValue(new Error('disk full'));
    section();
    fireEvent.click(screen.getByRole('button', { name: t('repo.learn.scaffold') }));
    expect((await screen.findByRole('alert')).textContent).toBe(t('repo.error.other', { error: 'disk full' }));
  });
});
