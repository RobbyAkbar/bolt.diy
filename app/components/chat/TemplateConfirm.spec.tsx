import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TemplateConfirm } from './TemplateConfirm';
import type { CatalogEntry, Suggestion } from '~/lib/templates/client';
import { templateAsk, templateChoosing } from '~/lib/templates/gate';

const entry = (id: string, name: string, whenToUse: string) => ({ id, name, whenToUse }) as unknown as CatalogEntry;
const one = entry('t1', 'Aplikasi internal', 'Formulir dan persetujuan');
const two = entry('t2', 'Situs publik', 'Halaman untuk umum');

const suggestion: Suggestion = {
  templateId: 't1',
  name: 'Aplikasi internal',
  reason: 'ada alur persetujuan',
  title: 'Cuti',
};

function show(catalog: CatalogEntry[], suggested: Suggestion | null) {
  const resolve = vi.fn();
  templateAsk.set({ text: 'buat', catalog, suggestion: suggested, resolve });

  const { container } = render(<TemplateConfirm />);
  expect(container.textContent).not.toMatch(/git|repo|template\.json/i);

  return resolve;
}

const next = () => screen.getByRole('button', { name: 'Lanjutkan' }) as HTMLButtonElement;
const name = () => screen.getByLabelText('Nama aplikasi') as HTMLInputElement;

afterEach(() => {
  cleanup();
  templateAsk.set(null);
  templateChoosing.set(false);
});

describe('TemplateConfirm', () => {
  it('renders nothing without a question', () => {
    expect(render(<TemplateConfirm />).container.innerHTML).toBe('');
  });

  it('says that it is choosing until the question is there', () => {
    templateChoosing.set(true);
    render(<TemplateConfirm />);
    expect(screen.getByRole('status').textContent).toBe('Memilih kerangka yang cocok…');
    cleanup();

    show([one, two], suggestion);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('names the suggested one with its reason and resolves the answer', () => {
    const resolve = show([one, two], suggestion);
    expect(screen.getByText('RakIT akan memakai kerangka Aplikasi internal karena ada alur persetujuan')).toBeTruthy();
    expect(name().value).toBe('Cuti');

    fireEvent.change(name(), { target: { value: ' ' } });
    expect(next().disabled).toBe(true);
    fireEvent.change(name(), { target: { value: 'Cuti karyawan' } });
    fireEvent.click(next());
    expect(resolve.mock.calls).toEqual([[{ templateId: 't1', projectName: 'Cuti karyawan' }]]);
  });

  it('leaves the reason out when there is none', () => {
    show([one, two], { ...suggestion, reason: '' });
    expect(screen.getByText('RakIT akan memakai kerangka Aplikasi internal.')).toBeTruthy();
  });

  it('names the only one, even without a suggestion', () => {
    const resolve = show([one], null);
    expect(screen.getByText('RakIT akan memakai kerangka Aplikasi internal.')).toBeTruthy();
    expect(next().disabled).toBe(true);
    fireEvent.change(name(), { target: { value: 'Cuti' } });
    fireEvent.click(next());
    expect(resolve).toHaveBeenCalledWith({ templateId: 't1', projectName: 'Cuti' });
  });

  it('offers a choice without a suggestion', () => {
    const resolve = show([one, two], null);
    expect(screen.getByText('Pilih kerangka untuk aplikasi Anda:')).toBeTruthy();
    fireEvent.change(name(), { target: { value: 'Cuti' } });
    expect(next().disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Situs publik — Halaman untuk umum' }));
    fireEvent.click(next());
    expect(resolve).toHaveBeenCalledWith({ templateId: 't2', projectName: 'Cuti' });
  });

  it('Batal resolves null', () => {
    const resolve = show([one, two], suggestion);
    fireEvent.click(screen.getByRole('button', { name: 'Batal' }));
    expect(resolve.mock.calls).toEqual([[null]]);
  });
});
