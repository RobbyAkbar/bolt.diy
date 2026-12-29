import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TemplateProgress } from './TemplateProgress';
import { t } from '~/lib/i18n';
import { en } from '~/lib/i18n/en';
import { id } from '~/lib/i18n/id';
import { currentProject, type OpenProject } from '~/lib/stores/project';
import { templateState, type TemplateView } from '~/lib/templates/client';

const mocks = vi.hoisted(() => ({ retryTemplate: vi.fn() }));

vi.mock('~/lib/templates/client', async (importOriginal) => ({ ...(await importOriginal<object>()), ...mocks }));

const project = { id: 'p1', name: 'Cuti', role: 'owner', held: true } as unknown as OpenProject;
const RETRY = 'Kosongkan workspace & pakai kerangka ini';

function show(view: Partial<TemplateView>, chatStarted = false) {
  templateState.set({ projectId: 'p1', view: { template: null, state: 'none', protectedPaths: [], ...view } });

  return render(<TemplateProgress chatStarted={chatStarted} />).container;
}

const fail = (code: string, rest: { error?: string; detail?: string; key?: string } = {}) =>
  show({ state: 'failed', failure: { code, error: '', ...rest } });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.retryTemplate.mockResolvedValue({ ok: true });
  currentProject.set(project);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  templateState.set(null);
  currentProject.set(undefined);
});

describe('TemplateProgress', () => {
  it('names the running step', () => {
    show({ state: 'running', step: 'setup' });
    expect(screen.getByText('Menyiapkan kerangka aplikasi… (memasang dependensi)')).toBeTruthy();
  });

  it('shows progress while the start is still in flight', () => {
    currentProject.set({ ...project, templateId: 't1' });
    render(<TemplateProgress />);
    expect(screen.getByText('Menyiapkan kerangka aplikasi…')).toBeTruthy();
  });

  it('before the first message, says that the project is ready and from which template', () => {
    const template = { id: 't1', slug: 'web', name: 'Web Internal' };

    show({ state: 'applied', template });
    expect(screen.getByRole('status').textContent).toBe(
      t('template.ready', { project: 'Cuti', template: 'Web Internal' }),
    );
    cleanup();

    expect(show({ state: 'applied', template }, true).innerHTML).toBe('');
  });

  it('shows nothing for a finished template without its row or another project', () => {
    expect(show({ state: 'applied' }).innerHTML).toBe('');
    cleanup();
    templateState.set({
      projectId: 'p2',
      view: { template: null, state: 'running', step: 'check', protectedPaths: [] },
    });
    expect(render(<TemplateProgress />).container.innerHTML).toBe('');
  });

  it.each([
    ['auth', {}, 'Kerangka tidak bisa diambil dari server perusahaan. Hubungi admin RakIT.'],
    ['no-sha', { error: 'Host Git menolak' }, 'Kerangka ini perlu disiapkan ulang oleh admin RakIT.'],
    ['timeout', {}, 'Penyiapan kerangka melewati batas waktu.'],
    ['bad-variable', { key: 'APP_NAME' }, 'Nilai APP_NAME tidak sesuai aturan kerangka.'],
    ['bad-variable', { error: 'Nilai variabel template tidak valid.' }, 'Nilai variabel template tidak valid.'],
    ['missing-toolchain', { error: 'Butuh dotnet' }, 'Butuh dotnet'],
    ['brand-new-code', {}, 'Kerangka tidak bisa dipasang. Coba lagi.'],
  ])('%s %j', (code, rest, text) => {
    fail(code, rest);
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByRole('button', { name: RETRY })).toBeNull();
  });

  const GIT_WORDS = /git|repo|token|template\.json/i;

  it('no failure text speaks of Git', () => {
    const codes = Object.keys(id)
      .filter((key) => key.startsWith('template.fail.'))
      .map((key) => key.slice('template.fail.'.length));

    expect(codes).toEqual(
      expect.arrayContaining([
        'auth',
        'unreachable',
        'no-sha',
        'no-host',
        'no-token',
        'has-repo',
        'not-running',
        'failed',
        'repo-project',
      ]),
    );

    for (const code of codes) {
      const text = fail(code, { error: 'Git repo token', key: 'APP_NAME' }).querySelector('p')!.textContent;
      expect(text).toBeTruthy();
      expect(text).not.toMatch(GIT_WORDS);
      cleanup();
    }
  });

  // The texts themselves: there is no localStorage here, so setLang cannot switch the rendered language.
  it('no English failure text speaks of Git', () => {
    const texts = Object.entries(en).filter(([key]) => key.startsWith('template.fail.'));

    expect(texts.map(([key]) => key)).toEqual(
      expect.arrayContaining(['template.fail.failed', 'template.fail.repo-project']),
    );

    for (const [, text] of texts) {
      expect(text).toBeTruthy();
      expect(text).not.toMatch(GIT_WORDS);
    }
  });

  it('keeps the output of a failed generator collapsed', () => {
    const container = fail('generator-failed', { error: 'Generator template gagal.', detail: 'NU1101' });
    expect(container.querySelector('details')!.open).toBe(false);
    expect(container.querySelector('details pre')!.textContent).toBe('NU1101');
  });

  it('empties the workspace only after a confirmation', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fail('not-empty');
    fireEvent.click(screen.getByRole('button', { name: RETRY }));
    expect(mocks.retryTemplate).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: RETRY }));
    });
    expect(mocks.retryTemplate).toHaveBeenCalledTimes(1);
  });

  it('tells that the setup of an applied template failed', () => {
    const container = show({ state: 'applied', setupFailed: { command: 'npm ci', tail: 'ERR' } });
    expect(screen.getByText('Kerangka terpasang, tetapi penyiapan gagal: npm ci')).toBeTruthy();
    expect(container.querySelector('details pre')!.textContent).toBe('ERR');
  });
});
