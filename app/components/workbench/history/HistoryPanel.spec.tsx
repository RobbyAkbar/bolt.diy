import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HistoryPanel } from './HistoryPanel';
import { t } from '~/lib/i18n';
import { runtimeKind } from '~/lib/runtime-adapter/choice';
import { savePoints, type SavePoint } from '~/lib/savepoints/client';
import { currentProject, type OpenProject } from '~/lib/stores/project';

const mocks = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn(), restore: vi.fn(), toast: vi.fn() }));

vi.mock('react-toastify', () => ({ toast: Object.assign(mocks.toast, { error: mocks.toast, info: mocks.toast }) }));
vi.mock('~/lib/stores/workbench', async () => {
  const { atom } = await import('nanostores');

  return { workbenchStore: { currentView: atom('history'), selectWorkbenchView: () => undefined } };
});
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
  runtimeKind.set('remote');
  open(true);
});
afterEach(cleanup);

describe('HistoryPanel', () => {
  it('shows the empty line', () => {
    render(<HistoryPanel />);
    expect(screen.getByText(t('history.empty'))).toBeTruthy();
  });

  it('lists points with one restore button, on the older', () => {
    seed([point('new', 'Versi baru'), point('old', 'Versi lama')]);
    render(<HistoryPanel />);
    expect(screen.getByText('Versi baru')).toBeTruthy();
    expect(screen.getByText('Versi lama')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: t('history.restore') })).toHaveLength(1);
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

  it('restores only after confirming', async () => {
    seed([point('new', 'a'), point('old', 'b')]);
    render(<HistoryPanel />);
    fireEvent.click(screen.getByRole('button', { name: t('history.restore') }));
    expect(mocks.restore).not.toHaveBeenCalled();

    const buttons = await screen.findAllByRole('button', { name: t('history.restore') });

    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(mocks.restore).toHaveBeenCalledWith('old'));
  });
});
