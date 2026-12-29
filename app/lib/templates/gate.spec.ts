import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CatalogEntry } from './client';
import { templateAsk, templateChoosing, templateGate } from './gate';
import { t } from '~/lib/i18n';
import { currentProject, type OpenProject } from '~/lib/stores/project';
import { sessionStore, type Me } from '~/lib/stores/session';
import { workbenchStore } from '~/lib/stores/workbench';

const mocks = vi.hoisted(() => ({ loadCatalog: vi.fn(), suggestTemplate: vi.fn(), applyTemplate: vi.fn() }));

const toastError = vi.hoisted(() => vi.fn());

vi.mock('react-toastify', () => ({ toast: { error: toastError } }));
vi.mock('./client', () => mocks);
vi.mock('~/lib/stores/workbench', async () => {
  const { map } = await import('nanostores');

  return { workbenchStore: { files: map({}) } };
});

const entry = (id: string) => ({ id, name: id, variables: [], requires: [], stackTags: [] }) as unknown as CatalogEntry;
const catalog = [entry('t1'), entry('t2')];
const suggestion = { templateId: 't1', name: 't1', reason: 'cocok', title: 'Cuti' };
const answer = { templateId: 't1', projectName: 'Cuti' };
const project = { id: 'p1', name: 'Gudang', role: 'owner', held: true, templateId: null } as unknown as OpenProject;
const file = (content: string) => ({ type: 'file' as const, content, isBinary: false });

const requirements = JSON.stringify({
  version: 1,
  summary: '',
  users: [],
  items: ['Ajukan cuti', 'Setujui cuti'].map((title, i) => ({
    id: `K-${i + 1}`,
    title,
    story: 's',
    acceptance: [],
    priority: 'must',
    status: 'proposed',
    origin: 'interview',
  })),
  data: [],
  screens: [],
  outOfScope: [],
  openQuestions: [],
});

const role = (value: Me['role']) => sessionStore.set({ status: 'ready', me: { userId: 'u1', role: value } as Me });
const asked = () => vi.waitFor(() => expect(templateAsk.get()).not.toBeNull());

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadCatalog.mockResolvedValue(catalog);
  mocks.suggestTemplate.mockResolvedValue({ suggestion, count: 2 });
  mocks.applyTemplate.mockResolvedValue({ ok: true });
  currentProject.set(undefined);
  workbenchStore.files.set({});
  role('business');
});

describe('templateGate', () => {
  it('lets a developer through without any request', async () => {
    role('developer');

    expect(await templateGate('buat')).toBe('proceed');
    expect(mocks.loadCatalog).not.toHaveBeenCalled();
    expect(mocks.suggestTemplate).not.toHaveBeenCalled();
  });

  it('proceeds on an empty catalog', async () => {
    mocks.loadCatalog.mockResolvedValue([]);

    expect(await templateGate('buat')).toBe('proceed');
    expect(mocks.suggestTemplate).not.toHaveBeenCalled();
  });

  it('proceeds in a project that holds files, a repository or a template', async () => {
    currentProject.set(project);
    workbenchStore.files.set({ '/home/project/src/a.ts': file('x') });
    expect(await templateGate('buat')).toBe('proceed');

    workbenchStore.files.set({});
    currentProject.set({ ...project, repoPath: 'corp/shop' });
    expect(await templateGate('buat')).toBe('proceed');

    currentProject.set({ ...project, templateId: 't1' });
    expect(await templateGate('buat')).toBe('proceed');
    expect(mocks.loadCatalog).not.toHaveBeenCalled();
  });

  it('asks in a project holding only its requirements, and sends their titles along', async () => {
    currentProject.set(project);
    workbenchStore.files.set({
      '/home/project/.rakit': { type: 'folder' },
      '/home/project/.rakit/requirements.json': file(requirements),
      '/home/project/deleted.ts': undefined,
    });

    const gate = templateGate('bangun');
    await asked();

    const text = mocks.suggestTemplate.mock.calls[0][0];
    expect(text).toContain('bangun');
    expect(text).toContain('Requirements:');
    expect(text).toContain('Ajukan cuti');
    expect(text).toContain('Setujui cuti');

    templateAsk.get()!.resolve(null);
    await gate;
  });

  it('says that it is choosing only while the suggestion is pending', async () => {
    let answerSuggest!: (value: unknown) => void;
    mocks.suggestTemplate.mockReturnValue(new Promise((resolve) => (answerSuggest = resolve)));

    const gate = templateGate('buat');
    await vi.waitFor(() => expect(mocks.suggestTemplate).toHaveBeenCalled());
    expect(templateChoosing.get()).toBe(true);

    answerSuggest({ suggestion, count: 2 });
    await asked();
    expect(templateChoosing.get()).toBe(false);
    templateAsk.get()!.resolve(null);
    await gate;

    mocks.suggestTemplate.mockRejectedValue(new Error('mati'));
    await expect(templateGate('buat')).rejects.toThrow('mati');
    expect(templateChoosing.get()).toBe(false);
  });

  it('applies the answer and proceeds', async () => {
    const gate = templateGate('buat');
    await asked();
    expect(templateAsk.get()).toMatchObject({ text: 'buat', catalog, suggestion });

    templateAsk.get()!.resolve(answer);

    expect(await gate).toBe('proceed');
    expect(mocks.applyTemplate.mock.calls).toEqual([[answer]]);
    expect(templateAsk.get()).toBeNull();
  });

  it('stops on Cancel', async () => {
    const gate = templateGate('buat');
    await asked();
    templateAsk.get()!.resolve(null);

    expect(await gate).toBe('stop');
    expect(mocks.applyTemplate).not.toHaveBeenCalled();
    expect(templateAsk.get()).toBeNull();
  });

  it('stops when the template could not be applied', async () => {
    mocks.applyTemplate.mockResolvedValue({ ok: false, code: 'auth', error: '' });

    const gate = templateGate('buat');
    await asked();
    templateAsk.get()!.resolve(answer);

    expect(await gate).toBe('stop');
  });

  it('tells a failure that has no project to be shown in, and only that', async () => {
    const run = async (result: unknown) => {
      mocks.applyTemplate.mockResolvedValue(result);

      const gate = templateGate('buat');
      await asked();
      templateAsk.get()!.resolve(answer);
      expect(await gate).toBe('stop');
    };

    await run({ ok: false, code: 'left', error: '' });
    expect(toastError).not.toHaveBeenCalled();

    await run({ ok: false, code: 'webcontainer', error: '' });
    expect(toastError.mock.calls).toEqual([[t('template.fail.webcontainer')]]);

    // TemplateProgress shows it in an open project.
    currentProject.set(project);
    await run({ ok: false, code: 'auth', error: '' });
    expect(toastError).toHaveBeenCalledTimes(1);
  });

  it('cuts the text to the 6 000 characters the server takes', async () => {
    const gate = templateGate('x'.repeat(7000));
    await asked();
    expect(mocks.suggestTemplate.mock.calls[0][0]).toHaveLength(6000);
    templateAsk.get()!.resolve(null);
    await gate;
  });

  it('stops a second message while the first one waits, leaving its card alone', async () => {
    const gate = templateGate('satu');
    await asked();
    expect(await templateGate('dua')).toBe('stop');
    expect(templateAsk.get()!.text).toBe('satu');
    templateAsk.get()!.resolve(null);
    await gate;
  });

  it('withdraws the card when another project opens', async () => {
    const gate = templateGate('buat');
    await asked();
    currentProject.set(project);

    expect(await gate).toBe('stop');
    expect(templateAsk.get()).toBeNull();
  });
});
