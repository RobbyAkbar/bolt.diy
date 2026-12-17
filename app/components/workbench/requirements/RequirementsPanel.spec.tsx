import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RequirementsPanel, RequirementsTabButton } from './RequirementsPanel';
import { REQUIREMENTS_PATH, type Requirements } from '~/lib/common/requirements';
import { requirementsEdited } from '~/lib/requirements/client';
import { currentProject, type OpenProject } from '~/lib/stores/project';
import { workbenchStore } from '~/lib/stores/workbench';
import { WORK_DIR } from '~/utils/constants';
import { path } from '~/utils/path';

const mocks = vi.hoisted(() => ({ write: vi.fn(), toastError: vi.fn() }));

vi.mock('react-toastify', () => ({ toast: { error: mocks.toastError } }));
vi.mock('~/lib/stores/workbench', async () => {
  const { atom } = await import('nanostores');
  const currentView = atom('code');

  return {
    workbenchStore: {
      files: atom({}),
      currentView,
      selectWorkbenchView: (view: string) => currentView.set(view),
    },
  };
});
vi.mock('~/lib/requirements/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/requirements/client')>()),
  writeRequirements: mocks.write,
}));

const FILE = path.join(WORK_DIR, REQUIREMENTS_PATH);

const doc: Requirements = {
  version: 1,
  summary: 'Aplikasi gudang',
  users: ['admin gudang'],
  items: [
    {
      id: 'K-1',
      title: 'Catat barang masuk',
      story: 'Sebagai admin, saya ingin mencatat barang masuk.',
      acceptance: ['Barang tersimpan'],
      priority: 'wajib',
      status: 'usulan',
      origin: 'wawancara',
    },
    {
      id: 'K-2',
      title: 'Laporan stok',
      story: 'Sebagai pemilik, saya ingin melihat stok.',
      acceptance: [],
      priority: 'sebaiknya',
      status: 'dibangun',
      origin: 'wawancara',
    },
  ],
  data: [{ entity: 'Barang', fields: ['nama', 'jumlah'] }],
  screens: [{ name: 'Beranda', purpose: 'Ringkasan stok' }],
  outOfScope: ['Kasir'],
  openQuestions: ['Berapa gudang?'],
};

const seed = (content: string | null) =>
  (workbenchStore.files as any).set(content === null ? {} : { [FILE]: { type: 'file', content, isBinary: false } });

const project = (role: OpenProject['role'], held: boolean) =>
  currentProject.set({ id: 'p1', role, held } as unknown as OpenProject);

const written = () => JSON.parse(mocks.write.mock.calls[0][0]) as Requirements;

describe('RequirementsPanel', () => {
  beforeEach(() => {
    mocks.write.mockReset().mockResolvedValue(undefined);
    mocks.toastError.mockReset();
    requirementsEdited.set(false);
    currentProject.set(undefined);
    seed(JSON.stringify(doc));
  });
  afterEach(cleanup);

  it('renders the items with status labels, the data table and the screens', () => {
    render(<RequirementsPanel />);

    expect(screen.getByText('Aplikasi gudang')).toBeTruthy();
    expect(screen.getByText('K-1')).toBeTruthy();
    expect(screen.getByText('Catat barang masuk')).toBeTruthy();
    expect(screen.getByText('usulan')).toBeTruthy();
    expect(screen.getByText('dibangun')).toBeTruthy();
    expect(screen.getByText('Barang')).toBeTruthy();
    expect(screen.getByText('nama, jumlah')).toBeTruthy();
    expect(screen.getByText('Beranda')).toBeTruthy();
    expect(screen.getByText('Kasir')).toBeTruthy();
    expect(screen.getByText('Berapa gudang?')).toBeTruthy();
  });

  it('invites the Interview mode when there is no file', () => {
    seed(null);
    render(<RequirementsPanel />);

    expect(screen.getByText(/Pilih mode Wawancara/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Tambah butir' })).toBeNull();
  });

  it('shows the invalid message and no edit button for a broken file', () => {
    seed('{ not json');
    render(<RequirementsPanel />);

    expect(screen.getByText(/rusak/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Tambah butir' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Ubah' })).toBeNull();
  });

  it('is read-only without the lease in a shared project', () => {
    project('editor', false);
    render(<RequirementsPanel />);

    expect(screen.getByText('Catat barang masuk')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Tambah butir' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Ubah' })).toBeNull();
  });

  it('is read-only for a viewer', () => {
    project('viewer', true);
    render(<RequirementsPanel />);

    expect(screen.queryByRole('button', { name: 'Tambah butir' })).toBeNull();
  });

  it('adds an item as K-3, origin masukan, status usulan, and flags the edit', async () => {
    render(<RequirementsPanel />);

    fireEvent.click(screen.getByRole('button', { name: 'Tambah butir' }));
    fireEvent.change(screen.getByLabelText('Judul'), { target: { value: 'Ekspor CSV' } });
    fireEvent.change(screen.getByLabelText(/^Kriteria/), { target: { value: 'Satu\nDua' } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));

    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));

    const item = written().items[2];
    expect(item).toMatchObject({
      id: 'K-3',
      title: 'Ekspor CSV',
      acceptance: ['Satu', 'Dua'],
      origin: 'masukan',
      status: 'usulan',
    });
    expect(requirementsEdited.get()).toBe(true);
  });

  it('refuses an editor accepting an item, writes nothing and keeps the form', async () => {
    project('editor', true);
    render(<RequirementsPanel />);

    fireEvent.click(screen.getAllByRole('button', { name: 'Ubah' })[1]);
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'diterima' } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));

    expect(await screen.findByText('Hanya pemilik proyek yang bisa menandai butir diterima.')).toBeTruthy();
    expect(mocks.toastError).toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
    expect(requirementsEdited.get()).toBe(false);
    expect(screen.getByLabelText('Status')).toBeTruthy();
  });

  it('lets an owner set diterima', async () => {
    project('owner', true);
    render(<RequirementsPanel />);

    fireEvent.click(screen.getAllByRole('button', { name: 'Ubah' })[1]);
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'diterima' } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));

    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    expect(written().items[1].status).toBe('diterima');
  });

  it('lets anyone accept in a local chat without a project', async () => {
    render(<RequirementsPanel />);

    fireEvent.click(screen.getAllByRole('button', { name: 'Ubah' })[1]);
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'diterima' } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));

    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
  });
});

describe('RequirementsTabButton', () => {
  afterEach(cleanup);

  it('selects the requirements view', () => {
    (workbenchStore.currentView as any).set('code');
    render(<RequirementsTabButton selected={false} />);

    fireEvent.click(screen.getByRole('button', { name: 'Kebutuhan' }));

    expect(workbenchStore.currentView.get()).toBe('requirements');
  });
});
