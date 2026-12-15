import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceRibbon } from './WorkspaceRibbon.client';
import { currentProject } from '~/lib/stores/project';

const mocks = vi.hoisted(() => ({ startEditing: vi.fn(), takeOver: vi.fn() }));

vi.mock('~/lib/stores/project', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/stores/project')>()),
  startEditing: mocks.startEditing,
  takeOver: mocks.takeOver,
}));

const BUDI = { userId: 'u2', name: 'Budi', expiresAt: '2030-01-01T00:00:00Z' };

const P = {
  id: 'p1',
  slug: 'gudang',
  name: 'Gudang',
  description: null,
  sandboxId: 's1',
  role: 'editor' as const,
  lease: null,
  archivedAt: null,
  updatedAt: '2026-01-01T00:00:00Z',
  held: false,
};

afterEach(() => {
  cleanup();
  currentProject.set(undefined);
  vi.clearAllMocks();
});

describe('WorkspaceRibbon', () => {
  it('renders nothing without a project', () => {
    expect(render(<WorkspaceRibbon />).container).toBeEmptyDOMElement();
  });

  it('is hidden while I hold the workspace', () => {
    currentProject.set({ ...P, held: true });
    expect(render(<WorkspaceRibbon />).container).toBeEmptyDOMElement();
  });

  it('editor sees the holder without a takeover button; reviewer and owner may take over after confirming', async () => {
    currentProject.set({ ...P, role: 'editor', lease: BUDI });

    const view = render(<WorkspaceRibbon />);
    expect(screen.getByRole('status')).toHaveTextContent('Hanya-baca — sedang dikerjakan Budi.');
    expect(screen.queryByRole('button', { name: 'Ambil alih' })).toBeNull();

    currentProject.set({ ...P, role: 'reviewer', lease: BUDI });
    view.rerender(<WorkspaceRibbon />);
    await userEvent.click(screen.getByRole('button', { name: 'Ambil alih' }));

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Ambil alih dari Budi? Pekerjaan Budi yang sedang berjalan akan berhenti.');
    expect(mocks.takeOver).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ambil alih' }));
    expect(mocks.takeOver).toHaveBeenCalledTimes(1);

    currentProject.set({ ...P, role: 'owner', lease: BUDI });
    view.rerender(<WorkspaceRibbon />);
    expect(screen.getByRole('button', { name: 'Ambil alih' })).toBeInTheDocument();
  });

  it('cancelling the confirmation does not take over', async () => {
    currentProject.set({ ...P, role: 'owner', lease: BUDI });
    render(<WorkspaceRibbon />);
    await userEvent.click(screen.getByRole('button', { name: 'Ambil alih' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Batal' }));
    expect(mocks.takeOver).not.toHaveBeenCalled();
  });

  it('free workspace: "Mulai mengedit" calls startEditing; a viewer has no button', async () => {
    currentProject.set({ ...P, role: 'editor' });

    const view = render(<WorkspaceRibbon />);
    expect(screen.getByRole('status')).toHaveTextContent('Hanya-baca — belum ada yang mengerjakan.');
    await userEvent.click(screen.getByRole('button', { name: 'Mulai mengedit' }));
    expect(mocks.startEditing).toHaveBeenCalledTimes(1);

    currentProject.set({ ...P, role: 'viewer' });
    view.rerender(<WorkspaceRibbon />);
    expect(screen.getByRole('status')).toHaveTextContent('Hanya-baca — peran Anda di proyek ini pelihat.');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
