import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectList } from './ProjectList.client';
import { currentProject } from '~/lib/stores/project';
import { sessionStore } from '~/lib/stores/session';

const mocks = vi.hoisted(() => ({
  listProjects: vi.fn(),
  listThreads: vi.fn(),
  archiveProject: vi.fn(),
  deleteById: vi.fn(),
  setRuntimeChoice: vi.fn(),
}));

vi.mock('~/lib/persistence/serverProjects', () => ({
  listProjects: mocks.listProjects,
  listThreads: mocks.listThreads,
  archiveProject: mocks.archiveProject,
}));
vi.mock('~/lib/persistence', () => ({ db: {}, deleteById: mocks.deleteById }));
vi.mock('~/lib/runtime-adapter/choice', () => ({
  setRuntimeChoice: mocks.setRuntimeChoice,
  page: { reload: vi.fn() },
}));

const project = (over: Record<string, unknown> = {}) => ({
  id: 'p1',
  slug: 'gudang',
  name: 'Gudang',
  description: null,
  sandboxId: 's1',
  role: 'owner',
  lease: { userId: 'u2', name: 'Budi', expiresAt: '2030-01-01T00:00:00Z' },
  archivedAt: null,
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

const thread = (over: Record<string, unknown> = {}) => ({
  id: 't-me',
  urlId: 'catatan-stok',
  description: 'Catatan stok',
  authorId: 'me',
  authorName: 'Saya',
  timestamp: '2026-01-01T00:00:00Z',
  revision: 1,
  ...over,
});

const budi = thread({
  id: '3f2c-id-utas-budi',
  urlId: 'laporan',
  description: 'Laporan',
  authorId: 'u2',
  authorName: 'Budi',
});

const renderList = (query = '') =>
  render(
    <MemoryRouter>
      <ProjectList query={query} />
    </MemoryRouter>,
  );

beforeEach(() => {
  sessionStore.set({
    status: 'ready',
    me: {
      userId: 'me',
      name: 'Saya',
      email: null,
      role: 'developer',
      runtimeMode: 'hybrid',
      features: { projects: true, orgModels: false, companyGit: false },
      logoutUrl: null,
    },
  });
  mocks.listProjects.mockResolvedValue([project(), project({ id: 'p2', name: 'Toko', lease: null })]);
  mocks.listThreads.mockResolvedValue([thread(), budi]);
  mocks.archiveProject.mockResolvedValue(undefined);
  mocks.deleteById.mockResolvedValue(undefined);
  mocks.setRuntimeChoice.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  currentProject.set(undefined);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('ProjectList', () => {
  it('reads the list again when another project is opened, so a new one appears', async () => {
    renderList();
    await screen.findByText('Gudang');
    expect(screen.queryByText('Cuti karyawan')).toBeNull();

    mocks.listProjects.mockResolvedValue([project(), project({ id: 'p9', name: 'Cuti karyawan', lease: null })]);
    act(() => currentProject.set({ id: 'p9', name: 'Cuti karyawan' } as never));
    expect(await screen.findByText('Cuti karyawan')).toBeInTheDocument();
  });

  it('shows projects and who holds them', async () => {
    renderList();
    expect(await screen.findByText('Gudang')).toBeInTheDocument();
    expect(screen.getByText('Budi is working here')).toBeInTheDocument();
    expect(screen.getByText('Toko')).toBeInTheDocument();
  });

  it('opening a project fetches its threads once; other people threads link by id and show the author', async () => {
    renderList();

    const toggle = await screen.findByRole('button', { name: 'Gudang' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(toggle);
    await userEvent.click(toggle);

    expect(await screen.findByRole('link', { name: /Catatan stok/ })).toHaveAttribute('href', '/chat/catatan-stok');
    expect(screen.getByRole('link', { name: /Laporan.*Budi/ })).toHaveAttribute('href', '/chat/3f2c-id-utas-budi');
    expect(mocks.listThreads).toHaveBeenCalledTimes(1);
    expect(mocks.listThreads).toHaveBeenCalledWith('p1');
  });

  it('opens the active project by itself', async () => {
    currentProject.set({ ...project(), held: false } as never);
    renderList();

    expect(await screen.findByRole('link', { name: /Catatan stok/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Gudang' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('gives viewers no "New thread" and only owners "Archive"', async () => {
    mocks.listProjects.mockResolvedValue([
      project({ role: 'viewer' }),
      project({ id: 'p2', name: 'Toko', role: 'editor', lease: null }),
    ]);
    renderList();
    await screen.findByText('Gudang');

    expect(screen.getAllByRole('button', { name: 'New thread' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Archive' })).toBeNull();
  });

  it('shows "Archive" for an owner', async () => {
    mocks.listProjects.mockResolvedValue([project()]);
    renderList();
    expect(await screen.findByRole('button', { name: 'Archive' })).toBeInTheDocument();
  });

  it('archiving calls archiveProject and removes the row', async () => {
    mocks.listProjects.mockResolvedValue([project()]);
    renderList();

    await userEvent.click(await screen.findByRole('button', { name: 'Archive' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/Archive project Gudang\?/)).toBeInTheDocument();
    expect(mocks.archiveProject).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Archive' }));

    expect(mocks.archiveProject).toHaveBeenCalledWith('p1');
    await waitFor(() => expect(screen.queryByText('Gudang')).toBeNull());
  });

  it('keeps the project when the archive is not confirmed', async () => {
    mocks.listProjects.mockResolvedValue([project()]);
    renderList();

    await userEvent.click(await screen.findByRole('button', { name: 'Archive' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));

    expect(mocks.archiveProject).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText('Gudang')).toBeInTheDocument();
  });

  it('filters projects by name', async () => {
    renderList('gud');
    expect(await screen.findByText('Gudang')).toBeInTheDocument();
    expect(screen.queryByText('Toko')).toBeNull();
  });

  it('only my own threads can be deleted', async () => {
    renderList();
    await userEvent.click(await screen.findByRole('button', { name: 'Gudang' }));
    await screen.findByRole('link', { name: /Catatan stok/ });

    const buttons = screen.getAllByRole('button', { name: 'Delete thread' });
    expect(buttons).toHaveLength(1);

    await userEvent.click(buttons[0]);
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete thread' }));

    expect(mocks.deleteById).toHaveBeenCalledWith({}, 't-me');
    await waitFor(() => expect(screen.queryByRole('link', { name: /Catatan stok/ })).toBeNull());
  });

  it('a new thread picks the webcontainer runtime unless a thread of the project is remote', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    mocks.listProjects.mockResolvedValue([project()]);
    renderList();

    await userEvent.click(await screen.findByRole('button', { name: 'New thread' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/?project=p1'));
    expect(mocks.setRuntimeChoice).toHaveBeenLastCalledWith('webcontainer');

    mocks.listThreads.mockResolvedValue([thread({ metadata: { runtime: 'remote' } })]);
    cleanup();
    renderList();
    await userEvent.click(await screen.findByRole('button', { name: 'New thread' }));
    await waitFor(() => expect(mocks.setRuntimeChoice).toHaveBeenLastCalledWith('remote'));

    // A repository project: Remote even before it has any thread.
    mocks.listThreads.mockResolvedValue([]);
    mocks.listProjects.mockResolvedValue([project({ repoPath: 'corp/shop' })]);
    mocks.setRuntimeChoice.mockClear();
    cleanup();
    renderList();
    await userEvent.click(await screen.findByRole('button', { name: 'New thread' }));
    await waitFor(() => expect(mocks.setRuntimeChoice).toHaveBeenLastCalledWith('remote'));
    vi.unstubAllGlobals();
  });

  it('opens the members dialog from the project menu', async () => {
    const onOpenMembers = vi.fn();
    mocks.listProjects.mockResolvedValue([project()]);
    render(
      <MemoryRouter>
        <ProjectList query="" onOpenMembers={onOpenMembers} />
      </MemoryRouter>,
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Members' }));
    expect(onOpenMembers).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1' }));
  });

  it('shows the empty state', async () => {
    mocks.listProjects.mockResolvedValue([]);
    renderList();
    expect(await screen.findByText('No projects yet')).toBeInTheDocument();
  });
});
