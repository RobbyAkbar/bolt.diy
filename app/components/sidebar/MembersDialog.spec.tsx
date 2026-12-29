import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MembersDialog } from './MembersDialog';
import { t } from '~/lib/i18n';
import type { ProjectView } from '~/lib/persistence/serverProjects';

const mocks = vi.hoisted(() => ({ listMembers: vi.fn(), setMember: vi.fn(), removeMember: vi.fn() }));

vi.mock('~/lib/persistence/serverProjects', () => mocks);

const project = (role: ProjectView['role'] = 'owner'): ProjectView => ({
  id: 'p1',
  slug: 'gudang',
  name: 'Gudang',
  description: null,
  sandboxId: 's1',
  role,
  lease: null,
  archivedAt: null,
  updatedAt: '2026-01-01T00:00:00Z',
});

const ANI = { userId: 'u-ani', role: 'owner', name: 'Ani', email: 'ani@x.id', globalRole: 'developer' };
const BUDI = { userId: 'u-budi', role: 'editor', name: 'Budi', email: 'budi@x.id', globalRole: 'developer' };
const SARI = { userId: 'u-sari', role: 'viewer', name: 'Sari', email: null, globalRole: 'business' };
const CITRA = { userId: 'u-citra', name: 'Citra', email: 'citra@x.id', globalRole: 'developer' };

const open = async (name: string) => userEvent.click(await screen.findByRole('button', { name }));

const pick = async (name: string, option: string) => {
  await open(name);
  await userEvent.click(screen.getByRole('menuitemradio', { name: option }));
};

beforeEach(() => {
  mocks.listMembers.mockResolvedValue({ members: [ANI, BUDI, SARI] });
  mocks.setMember.mockResolvedValue({});
  mocks.removeMember.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('MembersDialog', () => {
  it('owner changes a role, removes, searches and adds a member', async () => {
    render(<MembersDialog project={project()} onClose={vi.fn()} />);
    expect(await screen.findByText('Budi')).toBeInTheDocument();
    expect(screen.getByText('budi@x.id')).toBeInTheDocument();
    expect(screen.getByText('Hanya orang yang sudah pernah masuk ke RakIT yang bisa ditambahkan.')).toBeInTheDocument();

    await pick('Peran Budi', t('project.role.viewer'));
    expect(mocks.setMember).toHaveBeenCalledWith('p1', 'u-budi', 'viewer');

    await userEvent.click(screen.getByRole('button', { name: 'Hapus Budi' }));
    expect(mocks.removeMember).toHaveBeenCalledWith('p1', 'u-budi');

    mocks.listMembers.mockResolvedValue({ members: [ANI, BUDI, SARI], candidates: [CITRA] });
    await userEvent.type(screen.getByRole('searchbox', { name: 'Cari orang (minimal 2 huruf)' }), 'ci');
    await waitFor(() => expect(mocks.listMembers).toHaveBeenCalledWith('p1', 'ci'));
    await pick('Pilih orang', 'Citra (citra@x.id)');
    await pick('Peran anggota baru', t('project.role.editor'));
    await userEvent.click(screen.getByRole('button', { name: 'Tambah' }));
    expect(mocks.setMember).toHaveBeenLastCalledWith('p1', 'u-citra', 'editor');
  });

  it('does not search for a single letter', async () => {
    render(<MembersDialog project={project()} onClose={vi.fn()} />);
    await screen.findByText('Budi');
    await userEvent.type(screen.getByRole('searchbox'), 'c');
    expect(mocks.listMembers).toHaveBeenCalledTimes(1);
  });

  it('disables Pemeriksa for business users; a 409 shows the last-owner message and a 400 the reviewer message', async () => {
    render(<MembersDialog project={project()} onClose={vi.fn()} />);
    await screen.findByText('Sari');

    const reviewer = { name: t('project.role.reviewer') };
    await open('Peran Sari');
    expect(screen.getByRole('menuitemradio', reviewer)).toHaveAttribute('aria-disabled', 'true');
    await userEvent.keyboard('{Escape}');
    await open('Peran Budi');
    expect(screen.getByRole('menuitemradio', reviewer)).not.toHaveAttribute('aria-disabled');
    await userEvent.keyboard('{Escape}');

    mocks.setMember.mockRejectedValueOnce(
      Object.assign(new Error('A project needs at least one owner'), { status: 409 }),
    );
    await pick('Peran Ani', t('project.role.editor'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Proyek harus punya minimal satu pemilik.');

    mocks.removeMember.mockRejectedValueOnce(
      Object.assign(new Error('Business users cannot be reviewers'), { status: 400 }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Hapus Sari' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Pengguna bisnis tidak bisa menjadi pemeriksa.');
  });

  it('non-owner: list only, no search box, roles disabled, no remove or add', async () => {
    render(<MembersDialog project={project('editor')} onClose={vi.fn()} />);
    await screen.findByText('Budi');
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(screen.getByRole('button', { name: 'Peran Budi' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Hapus Budi' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Tambah' })).toBeNull();
  });

  it('renders nothing for a null project and closes via the close button', async () => {
    const onClose = vi.fn();
    const view = render(<MembersDialog project={null} onClose={onClose} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    view.rerender(<MembersDialog project={project()} onClose={onClose} />);
    await screen.findByText('Budi');
    await userEvent.click(screen.getByRole('button', { name: 'Tutup' }));
    expect(onClose).toHaveBeenCalled();
  });
});
