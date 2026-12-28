import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RepoSection } from './RepoSection';
import { t } from '~/lib/i18n';
import { autoClone, repoState, type RepoView } from '~/lib/repo/client';
import { page } from '~/lib/runtime-adapter/choice';
import { currentProject, type OpenProject } from '~/lib/stores/project';
import { sessionStore, type Me } from '~/lib/stores/session';

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  op: vi.fn(),
  publish: vi.fn(),
  saveAll: vi.fn(),
  loadTree: vi.fn(),
  replace: vi.fn(),
}));

vi.mock('~/lib/stores/workbench', async () => {
  const { map } = await import('nanostores');

  return { workbenchStore: { files: map({}), saveAllFiles: mocks.saveAll, loadTree: mocks.loadTree } };
});
vi.mock('~/lib/repo/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/repo/client')>()),
  loadRepo: mocks.load,
  repoOp: mocks.op,
  cloneReplacing: mocks.replace,
  publishRepo: mocks.publish,
}));

const reload = vi.spyOn(page, 'reload').mockImplementation(() => undefined);

const make = (over: Partial<RepoView> = {}, git: Partial<NonNullable<RepoView['git']>> | null = {}): RepoView => ({
  connected: true,
  host: { id: 'h', name: 'GitLab' },
  repoPath: 'grp/app',
  baseBranch: 'main',
  workBranch: 'rakit/app/1',
  cycle: 1,
  pr: null,
  canPublish: true,
  git: git && {
    initialized: true,
    head: 'abc',
    dirty: false,
    branch: 'rakit/app/1',
    merging: false,
    conflicts: [],
    ...git,
  },
  ...over,
});

const as = (role: Me['role'], held = true) => {
  sessionStore.set({ status: 'ready', me: { role } as Me });
  currentProject.set({ id: 'p1', held } as unknown as OpenProject);
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.load.mockResolvedValue(undefined);
  mocks.op.mockResolvedValue({ ok: true });
  mocks.publish.mockResolvedValue({ ok: true });
  mocks.saveAll.mockResolvedValue(undefined);
  mocks.loadTree.mockResolvedValue(true);
  as('developer');
  repoState.set(make());
  autoClone.set(null);
});
afterEach(cleanup);

describe('RepoSection', () => {
  it('renders nothing for a business user', () => {
    as('business');

    const { container } = render(<RepoSection />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing when the project is not connected', () => {
    repoState.set(make({ connected: false }));

    const { container } = render(<RepoSection />);
    expect(container).toBeEmptyDOMElement();
  });

  it('not cloned: the clone button for the holder, none otherwise', async () => {
    repoState.set(make({}, { initialized: false }));
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.clone')));
    await waitFor(() => expect(mocks.op).toHaveBeenCalledWith('clone'));
    await waitFor(() => expect(mocks.loadTree).toHaveBeenCalled());
    cleanup();
    as('developer', false);
    render(<RepoSection />);
    expect(screen.queryByText(t('repo.clone'))).toBeNull();
  });

  it('git unreadable: no clone button, only the unavailable text', () => {
    repoState.set(make({}, null));
    render(<RepoSection />);
    expect(screen.queryByText(t('repo.clone'))).toBeNull();
    expect(screen.getByText(t('repo.unavailable'))).toBeTruthy();
  });

  it('a stopped workspace has its own text', async () => {
    mocks.op.mockResolvedValue({ ok: false, code: 'not-running', error: 'Workspace is not running', extra: {} });
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.sync')));
    expect((await screen.findByRole('alert')).textContent).toBe(t('repo.error.not-running'));
  });

  it('cloned: sync saves the editor first, publish is offered', async () => {
    render(<RepoSection />);
    expect(screen.getByText(t('repo.publish'))).toBeTruthy();
    fireEvent.click(screen.getByText(t('repo.sync')));
    await waitFor(() => expect(mocks.op).toHaveBeenCalledWith('sync'));
    expect(mocks.saveAll).toHaveBeenCalled();
    await waitFor(() => expect(mocks.loadTree).toHaveBeenCalled());
  });

  it('publish with an empty title does not call publishRepo', async () => {
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.publish')));
    fireEvent.submit(screen.getByLabelText(t('repo.publish.title')).closest('form')!);
    await new Promise((r) => setTimeout(r, 10));
    expect(mocks.publish).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(t('repo.publish.title')), { target: { value: 'Judul' } });
    fireEvent.submit(screen.getByLabelText(t('repo.publish.title')).closest('form')!);
    await waitFor(() => expect(mocks.publish).toHaveBeenCalledWith('Judul', ''));
  });

  it('a send that used a merge request already on the host says the typed title was not used', async () => {
    mocks.publish.mockResolvedValueOnce({ ok: true, adopted: true });
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.publish')));
    fireEvent.change(screen.getByLabelText(t('repo.publish.title')), { target: { value: 'Judul' } });
    fireEvent.submit(screen.getByLabelText(t('repo.publish.title')).closest('form')!);
    expect(await screen.findByText(t('repo.published.adopted'))).toBeTruthy();
  });

  it('a runtime that does not answer has its own text', async () => {
    mocks.op.mockResolvedValue({ ok: false, code: 'unavailable', error: 'Runtime unavailable', extra: {} });
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.sync')));
    expect((await screen.findByRole('alert')).textContent).toBe(t('repo.error.unavailable'));
  });

  it('merging: the agent is offered to the holder only', () => {
    repoState.set(make({}, { merging: true, conflicts: ['src/a.ts'] }));
    render(<RepoSection />);
    screen.getByRole('button', { name: t('repo.merge.ai') });
    cleanup();
    as('developer', false);
    render(<RepoSection />);
    expect(screen.queryByRole('button', { name: t('repo.merge.ai') })).toBeNull();
  });

  it('merging with no conflicted file left: nothing to hand to the agent', () => {
    repoState.set(make({}, { merging: true, conflicts: [] }));
    render(<RepoSection />);
    screen.getByRole('button', { name: t('repo.merge.continue') });
    expect(screen.queryByRole('button', { name: t('repo.merge.ai') })).toBeNull();
  });

  it('merging: conflict text, files, both merge buttons and no publish/sync', () => {
    repoState.set(make({}, { merging: true, conflicts: ['src/a.ts', 'src/b.ts'] }));
    render(<RepoSection />);
    expect(screen.getByText(t('repo.conflict'))).toBeTruthy();
    expect(screen.getByText('src/a.ts')).toBeTruthy();
    expect(screen.getByText('src/b.ts')).toBeTruthy();
    expect(screen.getByText(t('repo.merge.continue'))).toBeTruthy();
    expect(screen.getByText(t('repo.merge.abort'))).toBeTruthy();
    expect(screen.queryByText(t('repo.publish'))).toBeNull();
    expect(screen.queryByText(t('repo.sync'))).toBeNull();
  });

  it('an open PR links out and sends "Kirim perubahan terbaru" with the title Pembaruan', async () => {
    repoState.set(make({ pr: { id: '7', url: 'https://git.example/mr/7', state: 'open' } }));
    render(<RepoSection />);

    const link = screen.getByText(t('repo.pr.open')).closest('a') ?? screen.getByRole('link');
    expect(link.getAttribute('href')).toBe('https://git.example/mr/7');
    expect(link.getAttribute('rel')).toBe('noreferrer');
    fireEvent.click(screen.getByText(t('repo.publish.again')));
    await waitFor(() => expect(mocks.publish).toHaveBeenCalledWith('Pembaruan', ''));
  });

  it('a merged PR offers the next cycle', async () => {
    repoState.set(make({ pr: { id: '7', url: 'https://git.example/mr/7', state: 'merged' } }));
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.next')));
    await waitFor(() => expect(mocks.op).toHaveBeenCalledWith('start'));
  });

  it('a secrets failure shows the count and the first file', async () => {
    mocks.op.mockResolvedValue({
      ok: false,
      code: 'secrets',
      error: 'x',
      extra: {
        findings: [
          { rule: 'r', file: 'config/.env', commit: 'abc' },
          { rule: 'r', file: 'b.txt', commit: 'abc' },
        ],
      },
    });
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.sync')));

    const text = await screen.findByRole('alert');
    expect(text.textContent).toContain('2');
    expect(text.textContent).toContain('config/.env');

    // Never sent: every commit of the branch may go.
    expect(text.textContent).toContain('git reset --soft $(git merge-base HEAD origin/main)`');
  });

  it('a secrets failure on a branch that was sent resets to what the server found on the host, not to the base', async () => {
    mocks.op.mockResolvedValue({
      ok: false,
      code: 'secrets',
      error: 'x',
      extra: { findings: [], resetRef: 'origin/rakit/app/1' },
    });
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.sync')));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'git reset --soft $(git merge-base HEAD origin/rakit/app/1)`',
    );
  });

  it('a refused send reloads the file tree: the host branch may have been merged into the workspace', async () => {
    repoState.set(make({ pr: { id: '7', url: 'https://git.example/mr/7', state: 'open' } }));
    mocks.publish.mockResolvedValue({ ok: false, code: 'host-merged', error: 'x', extra: {} });
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.publish.again')));
    expect((await screen.findByRole('alert')).textContent).toBe(t('repo.error.host-merged'));
    expect(mocks.loadTree).toHaveBeenCalled();
  });

  it.each(['no-scanner', 'host-ahead', 'nothing'])('%s has its own words, not the runtime text', async (code) => {
    mocks.op.mockResolvedValue({ ok: false, code, error: 'raw runtime text', extra: {} });
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.sync')));
    expect((await screen.findByRole('alert')).textContent).toBe(t(`repo.error.${code}`));
  });

  it('an auth failure picks the text by tokenSource', async () => {
    mocks.op.mockResolvedValue({ ok: false, code: 'auth', error: 'x', extra: { tokenSource: 'service' } });
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.sync')));
    expect((await screen.findByRole('alert')).textContent).toBe(t('repo.error.auth.service'));
  });

  it('an auth failure without tokenSource blames the service token', async () => {
    mocks.op.mockResolvedValue({ ok: false, code: 'auth', error: 'x', extra: {} });
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.sync')));
    expect((await screen.findByRole('alert')).textContent).toBe(t('repo.error.auth.service'));
  });

  it('cloned without a work branch (half-finished clone) offers the next cycle', async () => {
    repoState.set(make({ workBranch: null }, { branch: 'main' }));
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.next')));
    await waitFor(() => expect(mocks.op).toHaveBeenCalledWith('start'));
  });

  it('a sync that left conflicts does not claim it is synced', async () => {
    mocks.op.mockImplementation(async () => {
      repoState.set(make({}, { merging: true, conflicts: ['a.ts'] }));

      return { ok: true };
    });
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.sync')));
    await screen.findByText('a.ts');
    expect(screen.queryByText(t('repo.synced'))).toBeNull();
  });

  it('the automatic clone shows as cloning, and its failure as the usual error with the button to retry', () => {
    repoState.set(make({ workBranch: null }, { initialized: false }));
    autoClone.set({ id: 'p1', running: true });

    const { rerender } = render(<RepoSection />);
    expect(screen.getByText(t('repo.cloning')).closest('button')!.disabled).toBe(true);

    autoClone.set({ id: 'p1', running: false, failure: { ok: false, code: 'not-empty', error: 'x', extra: {} } });
    rerender(<RepoSection />);
    expect(screen.getByRole('alert').textContent).toBe(t('repo.error.not-empty'));
    expect(screen.getByText(t('repo.clone')).closest('button')!.disabled).toBe(false);
  });

  it('a clone refused as not-empty offers to empty the workspace, and asks before doing it', async () => {
    repoState.set(make({ workBranch: null }, { initialized: false }));
    mocks.op.mockResolvedValue({ ok: false, code: 'not-empty', error: 'x', extra: {} });
    mocks.replace.mockResolvedValue({ ok: true });
    render(<RepoSection />);
    expect(screen.queryByText(t('repo.clone.replace'))).toBeNull();

    fireEvent.click(screen.getByText(t('repo.clone')));
    fireEvent.click(await screen.findByText(t('repo.clone.replace')));
    expect(mocks.replace).not.toHaveBeenCalled();
    expect(screen.getByText(t('repo.clone.replace.confirm'))).toBeTruthy();

    fireEvent.click(screen.getByText(t('repo.clone.replace.no')));
    expect(screen.queryByText(t('repo.clone.replace.confirm'))).toBeNull();

    fireEvent.click(screen.getByText(t('repo.clone.replace')));
    fireEvent.click(screen.getByText(t('repo.clone.replace.yes')));
    await waitFor(() => expect(mocks.replace).toHaveBeenCalledTimes(1));

    // Deleted files leave the tree only with a fresh page.
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(t('repo.clone.replace'))).toBeNull();
  });

  it.each(['not-empty', 'dirty'])(
    'before any work branch, a start refused as %s gets the same way out',
    async (code) => {
      repoState.set(make({ workBranch: null }));
      mocks.op.mockResolvedValue({ ok: false, code, error: 'x', extra: {} });
      mocks.replace.mockResolvedValue({ ok: true });
      render(<RepoSection />);
      fireEvent.click(screen.getByText(t('repo.next')));
      fireEvent.click(await screen.findByText(t('repo.clone.replace')));
      fireEvent.click(screen.getByText(t('repo.clone.replace.yes')));
      await waitFor(() => expect(mocks.replace).toHaveBeenCalledTimes(1));
    },
  );

  it.each(['not-empty', 'dirty'])('with a work branch, %s never offers to empty the workspace', async (code) => {
    repoState.set(make({ pr: { id: '1', url: 'u', state: 'merged' } }));
    mocks.op.mockResolvedValue({ ok: false, code, error: 'berkas x', extra: {} });
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.next')));
    expect((await screen.findByRole('alert')).textContent).toBe(t('repo.error.other', { error: 'berkas x' }));
    expect(screen.queryByText(t('repo.clone.replace'))).toBeNull();
  });

  it('the automatic clone refused as not-empty offers the same; nobody but the holder sees it', () => {
    repoState.set(make({ workBranch: null }, { initialized: false }));
    autoClone.set({ id: 'p1', running: false, failure: { ok: false, code: 'not-empty', error: 'x', extra: {} } });
    render(<RepoSection />);
    expect(screen.getByText(t('repo.clone.replace'))).toBeTruthy();
    cleanup();
    as('developer', false);
    render(<RepoSection />);
    expect(screen.queryByText(t('repo.clone.replace'))).toBeNull();
  });

  it('an unknown code falls back to the generic text with the server error', async () => {
    mocks.op.mockResolvedValue({ ok: false, code: 'dirty', error: 'boom', extra: {} });
    render(<RepoSection />);
    fireEvent.click(screen.getByText(t('repo.sync')));
    expect((await screen.findByRole('alert')).textContent).toBe(t('repo.error.other', { error: 'boom' }));
  });
});
