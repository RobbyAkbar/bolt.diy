import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HistoryPanel } from './HistoryPanel';
import { t } from '~/lib/i18n';
import { runtimeKind } from '~/lib/runtime-adapter/choice';
import { savePoints, type SavePoint } from '~/lib/savepoints/client';
import { currentProject, type OpenProject } from '~/lib/stores/project';

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  save: vi.fn(),
  restore: vi.fn(),
  toast: vi.fn(),
  saveAll: vi.fn(),
  loadTree: vi.fn(),
}));

vi.mock('react-toastify', () => ({
  toast: Object.assign(mocks.toast, { error: mocks.toast, info: mocks.toast, success: mocks.toast }),
}));
vi.mock('~/lib/stores/workbench', async () => {
  const { atom } = await import('nanostores');

  return {
    workbenchStore: {
      currentView: atom('history'),
      selectWorkbenchView: () => undefined,
      saveAllFiles: mocks.saveAll,
      loadTree: mocks.loadTree,
    },
  };
});
vi.mock('~/lib/repo/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/repo/client')>()),
  loadRepo: vi.fn(),
}));
vi.mock('~/lib/savepoints/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/savepoints/client')>()),
  loadSavePoints: mocks.load,
  savePoint: mocks.save,
  restoreSavePoint: mocks.restore,
}));

const point = (sha: string, subject: string) => ({ sha, subject, authorName: 'Budi', at: '2026-01-01T10:00:00Z' });
const open = (held: boolean) => currentProject.set({ id: 'p1', held } as unknown as OpenProject);

/** The mounted panel reloads; the stubbed load stands in for the server's answer. */
const seed = (points: SavePoint[]) => mocks.load.mockImplementation(async () => savePoints.set(points));

beforeEach(() => {
  vi.clearAllMocks();
  seed([]);
  mocks.save.mockResolvedValue(true);
  mocks.restore.mockResolvedValue(true);
  mocks.saveAll.mockResolvedValue(undefined);
  mocks.loadTree.mockResolvedValue(true);
  runtimeKind.set('remote');
  open(true);
});
afterEach(cleanup);

describe('HistoryPanel', () => {
  it('shows the empty line', () => {
    render(<HistoryPanel />);
    expect(screen.getByText(t('history.empty'))).toBeTruthy();
  });

  it('lists points with a restore button on each, the newest too', () => {
    seed([point('new', 'Versi baru'), point('old', 'Versi lama')]);
    render(<HistoryPanel />);
    expect(screen.getByText('Versi baru')).toBeTruthy();
    expect(screen.getByText('Versi lama')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: t('history.restore') })).toHaveLength(2);
  });

  it('read-only when not held', () => {
    open(false);
    seed([point('new', 'a'), point('old', 'b')]);
    render(<HistoryPanel />);
    expect(screen.queryByRole('button', { name: t('history.save') })).toBeNull();
    expect(screen.queryByRole('button', { name: t('history.restore') })).toBeNull();
    expect(screen.getByText(t('history.readonly'))).toBeTruthy();
  });

  it('says unavailable when not Remote', () => {
    runtimeKind.set('webcontainer');
    render(<HistoryPanel />);
    expect(screen.getByText(t('history.unavailable'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: t('history.save') })).toBeNull();
  });

  it('saves with the note', async () => {
    render(<HistoryPanel />);
    fireEvent.change(screen.getByPlaceholderText(t('history.save.placeholder')), { target: { value: 'demo' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: t('history.save') }));
    });
    expect(mocks.save).toHaveBeenCalledWith('demo');
    expect(mocks.saveAll.mock.invocationCallOrder[0]).toBeLessThan(mocks.save.mock.invocationCallOrder[0]);
  });

  it('does not save when writing open drafts fails', async () => {
    mocks.saveAll.mockRejectedValue(new Error('disk'));
    render(<HistoryPanel />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: t('history.save') }));
    });
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.toast).toHaveBeenCalledWith(t('history.failed', { error: 'disk' }));
  });

  it('maps a save refused while merging to the merge hint', async () => {
    mocks.save.mockRejectedValue(Object.assign(new Error('merge in progress'), { status: 409, code: 'merging' }));
    render(<HistoryPanel />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: t('history.save') }));
    });
    expect(mocks.toast).toHaveBeenCalledWith(t('repo.merging.save'));
  });

  it('maps a save refused before the clone to the not-cloned text', async () => {
    mocks.save.mockRejectedValue(
      Object.assign(new Error('Repository code has not been taken yet'), { status: 409, code: 'not-cloned' }),
    );
    render(<HistoryPanel />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: t('history.save') }));
    });
    expect(mocks.toast).toHaveBeenCalledWith(t('repo.error.not-cloned'));
  });

  it('shows unavailable without a toast when the save hits a stopped workspace', async () => {
    mocks.save.mockRejectedValue(Object.assign(new Error('Workspace is not running'), { status: 409 }));
    render(<HistoryPanel />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: t('history.save') }));
    });
    expect(screen.getByText(t('history.unavailable'))).toBeTruthy();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('keeps the note when the save fails', async () => {
    mocks.save.mockRejectedValue(new Error('boom'));
    render(<HistoryPanel />);

    const input = screen.getByPlaceholderText(t('history.save.placeholder')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'demo' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: t('history.save') }));
    });
    expect(input.value).toBe('demo');
  });

  it('restores only after confirming, drafts first, then reloads the file tree', async () => {
    seed([point('new', 'a'), point('old', 'b')]);
    render(<HistoryPanel />);
    fireEvent.click(screen.getAllByRole('button', { name: t('history.restore') })[1]);
    expect(mocks.restore).not.toHaveBeenCalled();

    const buttons = await screen.findAllByRole('button', { name: t('history.restore') });

    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(mocks.loadTree).toHaveBeenCalled());
    expect(mocks.restore).toHaveBeenCalledWith('old');
    expect(mocks.saveAll.mock.invocationCallOrder[0]).toBeLessThan(mocks.restore.mock.invocationCallOrder[0]);
    expect(mocks.restore.mock.invocationCallOrder[0]).toBeLessThan(mocks.loadTree.mock.invocationCallOrder[0]);
  });

  it('a failing tree reload does not turn a restore into a failure', async () => {
    mocks.loadTree.mockRejectedValue(new Error('watch'));
    seed([point('new', 'a')]);
    render(<HistoryPanel />);
    fireEvent.click(screen.getByRole('button', { name: t('history.restore') }));

    const buttons = await screen.findAllByRole('button', { name: t('history.restore') });

    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(mocks.loadTree).toHaveBeenCalled());
    expect(mocks.restore).toHaveBeenCalledWith('new');
    expect(mocks.toast).toHaveBeenCalledWith(t('history.restored'));
  });
});
