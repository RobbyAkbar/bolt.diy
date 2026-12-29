import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TemplateCatalog } from './TemplateCatalog';
import { sessionStore, type Me } from '~/lib/stores/session';
import type { CatalogEntry } from '~/lib/templates/client';

const mocks = vi.hoisted(() => ({ loadCatalog: vi.fn(), applyTemplate: vi.fn() }));

vi.mock('~/lib/templates/client', async (importOriginal) => ({ ...(await importOriginal<object>()), ...mocks }));

const entry: CatalogEntry = {
  id: 't1',
  slug: 'dotnet-react',
  name: '.NET + React',
  description: 'Aplikasi internal',
  whenToUse: null,
  stackTags: ['dotnet', 'react'],
  icon: null,
  requires: ['dotnet'],
  variables: [{ key: 'APP_NAME', label: 'Nama kode' }],
};

const role = (value: Me['role']) => sessionStore.set({ status: 'ready', me: { userId: 'u1', role: value } as Me });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadCatalog.mockResolvedValue([entry]);
  mocks.applyTemplate.mockResolvedValue({ ok: true });
  role('developer');
});

afterEach(() => {
  cleanup();
  sessionStore.set({ status: 'loading', me: null });
});

async function openForm() {
  render(<TemplateCatalog />);
  fireEvent.click(await screen.findByRole('button', { name: /\.NET \+ React/ }));
  fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Cuti karyawan' } });
}

const submit = () => screen.getByRole('button', { name: 'Create project' }) as HTMLButtonElement;

describe('TemplateCatalog', () => {
  it('renders nothing for a business user', async () => {
    role('business');

    const { container } = render(<TemplateCatalog />);
    await Promise.resolve();
    expect(container.innerHTML).toBe('');
    expect(mocks.loadCatalog).not.toHaveBeenCalled();
  });

  it('renders nothing for an empty catalog', async () => {
    mocks.loadCatalog.mockResolvedValue([]);

    const { container } = render(<TemplateCatalog />);
    await waitFor(() => expect(mocks.loadCatalog).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
  });

  it('shows what a template is and needs', async () => {
    render(<TemplateCatalog />);
    expect(await screen.findByText('Start from a company template')).toBeTruthy();
    expect(screen.getByText('Aplikasi internal')).toBeTruthy();
    expect(screen.getByText('react')).toBeTruthy();
    expect(screen.getByText('Needs: dotnet')).toBeTruthy();
  });

  it('derives APP_NAME as a placeholder and does not send an empty field', async () => {
    await openForm();
    expect((screen.getByLabelText('Nama kode') as HTMLInputElement).placeholder).toBe('CutiKaryawan');

    fireEvent.click(submit());
    expect(mocks.applyTemplate.mock.calls).toEqual([[{ templateId: 't1', projectName: 'Cuti karyawan' }]]);
    expect(mocks.applyTemplate.mock.calls[0][0]).not.toHaveProperty('variables');
    await waitFor(() => expect(submit().disabled).toBe(false));
  });

  it('sends a typed variable, disabled while it runs', async () => {
    let finish!: (result: unknown) => void;
    mocks.applyTemplate.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await openForm();
    fireEvent.change(screen.getByLabelText('Nama kode'), { target: { value: 'Hr.Cuti' } });
    fireEvent.click(submit());

    expect(mocks.applyTemplate.mock.calls[0][0].variables).toEqual({ APP_NAME: 'Hr.Cuti' });
    expect(submit().disabled).toBe(true);
    finish({ ok: true });
    await waitFor(() => expect(submit().disabled).toBe(false));
  });

  it('runs one apply at a time: every other card is disabled meanwhile', async () => {
    let finish!: (result: unknown) => void;
    mocks.applyTemplate.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    mocks.loadCatalog.mockResolvedValue([entry, { ...entry, id: 't2', name: 'Situs publik' }]);
    await openForm();

    const other = screen.getByRole('button', { name: /Situs publik/ }) as HTMLButtonElement;
    fireEvent.click(submit());
    expect(other.disabled).toBe(true);

    finish({ ok: true });
    await waitFor(() => expect(other.disabled).toBe(false));
  });

  it('shows a failure that has no project to be shown in', async () => {
    mocks.applyTemplate.mockResolvedValue({ ok: false, code: 'webcontainer', error: 'x' });
    await openForm();
    fireEvent.click(submit());
    expect(await screen.findByText('Templates can only be used on the Remote runtime.')).toBeTruthy();
  });
});
