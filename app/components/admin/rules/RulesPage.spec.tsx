import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RulesPage } from './RulesPage';

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === 'PUT'
      ? new Response(JSON.stringify({ ok: true }), { status: 200 })
      : new Response(JSON.stringify({ rules: '', publicStarters: false }), { status: 200 }),
  );
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('RulesPage', () => {
  it('shows the byte counter and blocks saving over 8 KB', async () => {
    render(<RulesPage />);

    const box = await screen.findByRole('textbox');
    fireEvent.change(box, { target: { value: 'é'.repeat(4097) } });

    expect(screen.getByText('8194 / 8192 byte')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Simpan' })).toHaveProperty('disabled', true);
  });

  it('saves rules and the switch with one PUT', async () => {
    render(<RulesPage />);

    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'Pakai TypeScript.' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));

    await waitFor(() => expect(screen.getByText('Tersimpan.')).toBeTruthy());

    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')!;
    expect(put[0]).toBe('/api/admin/rules');
    expect(JSON.parse(put[1].body)).toEqual({ rules: 'Pakai TypeScript.', publicStarters: true });
  });

  it('shows the error when the initial GET rejects', async () => {
    fetchMock.mockImplementation(async () => {
      throw new Error('offline');
    });
    render(<RulesPage />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('offline');
  });

  it('shows the error when the PUT rejects', async () => {
    render(<RulesPage />);

    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'x' } });
    fetchMock.mockImplementation(async () => {
      throw new Error('offline');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('offline');
  });

  it('disables Save while a PUT is pending, so a second click sends no second PUT', async () => {
    render(<RulesPage />);

    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'x' } });

    let release!: () => void;
    fetchMock.mockImplementation(
      () => new Promise<Response>((resolve) => (release = () => resolve(new Response('{"ok":true}', { status: 200 })))),
    );

    const button = screen.getByRole('button', { name: 'Simpan' });
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => expect(button).toHaveProperty('disabled', true));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1);

    release();
    await waitFor(() => expect(screen.getByText('Tersimpan.')).toBeTruthy());
  });
});
