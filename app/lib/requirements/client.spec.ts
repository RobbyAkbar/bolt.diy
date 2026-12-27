import { beforeEach, describe, expect, it, vi } from 'vitest';
import { REQUIREMENTS_PATH, serializeRequirements, type Requirements } from '~/lib/common/requirements';
import type { FileMap } from '~/lib/stores/files';
import { WORK_DIR } from '~/utils/constants';

const mocks = vi.hoisted(() => ({
  saveFileContent: vi.fn(async (_path: string, _content: string) => true),
  files: { get: vi.fn((): Record<string, unknown> => ({})) },
  sendBlock: vi.fn((): string | null => null),
  holdsLease: vi.fn(() => true),
  currentProject: { get: vi.fn((): unknown => undefined) },
}));

vi.mock('~/lib/stores/workbench', () => ({
  workbenchStore: { saveFileContent: mocks.saveFileContent, files: mocks.files },
}));
vi.mock('~/lib/stores/project', () => ({
  sendBlock: mocks.sendBlock,
  holdsLease: mocks.holdsLease,
  currentProject: mocks.currentProject,
}));

const {
  agreeRequirements,
  applyModelUpdate,
  completedRequirementIds,
  initialChatMode,
  readRequirements,
  recordBuiltRequirements,
  requirementsEdited,
  runRequirementsTool,
  takeRequirementsEdited,
  writeRequirements,
} = await import('./client');

const FULL_PATH = `${WORK_DIR}/${REQUIREMENTS_PATH}`;

type Item = Requirements['items'][number];

const item = (id: string, status: Item['status'], extra: Partial<Item> = {}): Item => ({
  id,
  title: `Butir ${id}`,
  story: 'Sebagai admin, saya ingin mencatat stok.',
  acceptance: ['Stok tersimpan'],
  priority: 'wajib',
  status,
  origin: 'wawancara',
  ...extra,
});

const doc = (items: Item[]): Requirements => ({
  version: 1,
  summary: 'Aplikasi gudang',
  users: ['admin'],
  items,
  data: [],
  screens: [],
  outOfScope: [],
  openQuestions: [],
});

const filesWith = (content: string): FileMap => ({ [FULL_PATH]: { type: 'file', content, isBinary: false } });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.files.get.mockReturnValue({});
  mocks.sendBlock.mockReturnValue(null);
  mocks.holdsLease.mockReturnValue(true);
  mocks.currentProject.get.mockReturnValue(undefined);
});

describe('readRequirements', () => {
  it('has no document and no error when the file is missing', () => {
    expect(readRequirements({})).toEqual({ doc: null });
  });

  it('returns the parsed document', () => {
    const d = doc([item('K-1', 'usulan')]);
    expect(readRequirements(filesWith(serializeRequirements(d)))).toEqual({ doc: d });
  });

  it('reports a broken file as an error', () => {
    const r = readRequirements(filesWith('{ nope'));
    expect(r.doc).toBeNull();
    expect(r.error).toBeTruthy();
  });
});

describe('applyModelUpdate', () => {
  it('returns serialized JSON whose statuses follow mergeModelUpdate', () => {
    const current = doc([item('K-1', 'disepakati'), item('K-2', 'dibangun')]);
    const proposed = doc([item('K-1', 'diterima'), item('K-3', 'disepakati')]);

    const r = applyModelUpdate(filesWith(serializeRequirements(current)), { document: proposed, done: false });

    expect(r.ok).toBe(true);

    if (!r.ok) {
      return;
    }

    const statuses = Object.fromEntries(r.doc.items.map((i) => [i.id, i.status]));
    expect(statuses).toEqual({ 'K-1': 'disepakati', 'K-2': 'dibangun', 'K-3': 'usulan' });
    expect(r.content).toBe(serializeRequirements(r.doc));
    expect(JSON.parse(r.content)).toEqual(r.doc);
  });

  it('creates the document when there is no file yet', () => {
    const r = applyModelUpdate({}, { document: doc([item('K-1', 'disepakati')]), done: true });
    expect(r.ok && r.doc.items.map((i) => i.status)).toEqual(['usulan']);
  });

  it('refuses to overwrite a broken existing file and tells the model the user must fix it', () => {
    const r = applyModelUpdate(filesWith('{ nope'), { document: doc([item('K-1', 'usulan')]), done: false });

    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain('invalid');
    expect(!r.ok && r.error).toContain('.rakit/requirements.json');
    expect(!r.ok && r.error).toMatch(/user must fix/i);
  });

  it('refuses an input over the size limit', () => {
    const big = Array.from({ length: 12 }, (_, n) =>
      item(`K-${n + 1}`, 'usulan', {
        story: 's'.repeat(600),
        acceptance: Array.from({ length: 10 }, () => 'a'.repeat(300)),
      }),
    );

    const r = applyModelUpdate({}, { document: doc(big), done: false });

    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain('32768');
    expect(!r.ok && r.error).toContain('40');
  });

  it('checks the limits on the merged document: kept agreed items plus new ones over 40 items', () => {
    const agreed = Array.from({ length: 30 }, (_, n) => item(`K-${n + 1}`, 'disepakati', { acceptance: [] }));
    const fresh = Array.from({ length: 15 }, (_, n) => item(`K-${n + 101}`, 'usulan', { acceptance: [] }));

    const r = applyModelUpdate(filesWith(serializeRequirements(doc(agreed))), { document: doc(fresh), done: false });

    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain('40');
  });

  it('refuses an input failing the schema and names the first issue path', () => {
    const bad = doc([item('K-1', 'usulan')]);

    const r = applyModelUpdate(
      {},
      { document: { ...bad, items: [{ ...bad.items[0], priority: 'segera' }] }, done: false },
    );

    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain('document.items.0.priority');
  });

  it('refuses an input without done', () => {
    expect(applyModelUpdate({}, { document: doc([]) }).ok).toBe(false);
  });
});

describe('completedRequirementIds', () => {
  it('reads the ids of a passing agent_complete output', () => {
    expect(completedRequirementIds({ completed: true, requirements: ['K-1'] })).toEqual(['K-1']);
  });

  it('gives [] for a blocked output, a failed one or a missing field', () => {
    expect(completedRequirementIds({ blocked: true, requirements: ['K-1'] })).toEqual([]);
    expect(completedRequirementIds({ completed: false, isError: true, requirements: ['K-1'] })).toEqual([]);
    expect(completedRequirementIds({ completed: true })).toEqual([]);
    expect(completedRequirementIds(undefined)).toEqual([]);
    expect(completedRequirementIds('done')).toEqual([]);
  });
});

describe('writeRequirements', () => {
  it('saves through the workbench at the full path', async () => {
    await writeRequirements('{}\n');
    expect(mocks.saveFileContent).toHaveBeenCalledWith(FULL_PATH, '{}\n');
  });
});

describe('runRequirementsTool', () => {
  const input = { document: doc([item('K-1', 'usulan')]), done: true };

  it('writes the merged document and reports it saved', async () => {
    await expect(runRequirementsTool(input)).resolves.toEqual({ saved: true, items: 1, done: true });
    expect(mocks.saveFileContent).toHaveBeenCalledWith(FULL_PATH, serializeRequirements(input.document));
  });

  it('tells the model which built items it tried to change, because they stay as stored', async () => {
    mocks.files.get.mockReturnValue(
      filesWith(serializeRequirements(doc([item('K-1', 'dibangun'), item('K-2', 'usulan')]))),
    );

    const changed = doc([item('K-1', 'dibangun', { title: 'Lihat semua' }), item('K-2', 'usulan', { title: 'Baru' })]);
    const output = await runRequirementsTool({ document: changed, done: false });

    expect(output).toMatchObject({ saved: true, locked: ['K-1'] });
    expect(output.note).toContain('K-1 already built or accepted');
    expect(mocks.saveFileContent.mock.calls[0][1]).toContain('"title": "Butir K-1"');
  });

  it('returns a tool error and writes nothing when sending is blocked (no lease)', async () => {
    mocks.sendBlock.mockReturnValue('project.readonly.send');

    const output = await runRequirementsTool(input);

    expect(output).toMatchObject({ isError: true });
    expect(mocks.sendBlock).toHaveBeenCalledWith('interview');
    expect(mocks.saveFileContent).not.toHaveBeenCalled();
  });

  it('returns a tool error and writes nothing for a broken existing file', async () => {
    mocks.files.get.mockReturnValue(filesWith('{ nope'));

    const output = await runRequirementsTool(input);

    expect(output).toMatchObject({ isError: true, error: expect.stringContaining('invalid') });
    expect(mocks.saveFileContent).not.toHaveBeenCalled();
  });

  it('returns a tool error when the write fails', async () => {
    mocks.saveFileContent.mockRejectedValueOnce(new Error('disk full'));
    await expect(runRequirementsTool(input)).resolves.toMatchObject({
      isError: true,
      error: expect.stringContaining('disk full'),
    });
  });
});

describe('recordBuiltRequirements', () => {
  const completion = (requirements: string[]) => [
    {
      type: 'tool-agent_complete',
      toolCallId: 'c1',
      state: 'output-available',
      input: {},
      output: { completed: true, requirements },
    },
  ];

  it('marks the referenced agreed items built and writes the file', async () => {
    mocks.files.get.mockReturnValue(
      filesWith(serializeRequirements(doc([item('K-1', 'disepakati'), item('K-2', 'disepakati')]))),
    );

    await recordBuiltRequirements(completion(['K-1']));

    expect(mocks.saveFileContent).toHaveBeenCalledTimes(1);

    const written = JSON.parse(mocks.saveFileContent.mock.calls[0][1]) as Requirements;
    expect(written.items.map((i) => i.status)).toEqual(['dibangun', 'disepakati']);
  });

  it('writes nothing when nothing changes, without a completion, or without a usable file', async () => {
    mocks.files.get.mockReturnValue(filesWith(serializeRequirements(doc([item('K-1', 'dibangun')]))));
    await recordBuiltRequirements(completion(['K-1']));
    await recordBuiltRequirements([{ type: 'text', text: 'halo' }]);
    await recordBuiltRequirements(undefined);

    mocks.files.get.mockReturnValue(filesWith('{ nope'));
    await recordBuiltRequirements(completion(['K-1']));

    mocks.files.get.mockReturnValue({});
    await recordBuiltRequirements(completion(['K-1']));

    expect(mocks.saveFileContent).not.toHaveBeenCalled();
  });

  it('writes nothing in a project whose lease this tab does not hold', async () => {
    mocks.files.get.mockReturnValue(filesWith(serializeRequirements(doc([item('K-1', 'disepakati')]))));
    mocks.currentProject.get.mockReturnValue({ id: 'p1' });
    mocks.holdsLease.mockReturnValue(false);

    await recordBuiltRequirements(completion(['K-1']));

    expect(mocks.saveFileContent).not.toHaveBeenCalled();
  });
});

describe('takeRequirementsEdited', () => {
  it('flags the next request once after a human edit, then clears the flag', () => {
    const context = { requirements: doc([item('K-1', 'usulan')]) };

    expect(takeRequirementsEdited(context, 'build')).toBe(context);

    requirementsEdited.set(true);
    expect(takeRequirementsEdited(context, 'build')).toEqual({ ...context, requirementsEdited: true });
    expect(requirementsEdited.get()).toBe(false);
    expect(takeRequirementsEdited(context, 'build')).toBe(context);
  });

  it('drops the flag when there is no usable document to send', () => {
    requirementsEdited.set(true);
    expect(takeRequirementsEdited(undefined, 'interview')).toBeUndefined();
    expect(requirementsEdited.get()).toBe(false);
  });

  it('keeps the flag through a discuss request, which carries no requirements block', () => {
    const context = { requirements: doc([item('K-1', 'usulan')]) };
    requirementsEdited.set(true);

    expect(takeRequirementsEdited(context, 'discuss')).toBe(context);
    expect(requirementsEdited.get()).toBe(true);
    expect(takeRequirementsEdited(context, 'interview')).toEqual({ ...context, requirementsEdited: true });
    expect(requirementsEdited.get()).toBe(false);
  });
});

describe('agreeRequirements', () => {
  it('writes every proposed item as disepakati, leaving the others alone', async () => {
    mocks.files.get.mockReturnValue(
      filesWith(serializeRequirements(doc([item('K-1', 'usulan'), item('K-2', 'dibangun')]))),
    );

    await expect(agreeRequirements()).resolves.toBe(true);

    const written = JSON.parse(mocks.saveFileContent.mock.calls[0][1]) as Requirements;
    expect(written.items.map((i) => i.status)).toEqual(['disepakati', 'dibangun']);
  });

  it('returns false and writes nothing for a broken or missing file', async () => {
    mocks.files.get.mockReturnValue(filesWith('{ nope'));
    await expect(agreeRequirements()).resolves.toBe(false);

    mocks.files.get.mockReturnValue({});
    await expect(agreeRequirements()).resolves.toBe(false);

    expect(mocks.saveFileContent).not.toHaveBeenCalled();
  });

  it('returns false and writes nothing when a build could not be sent (no lease)', async () => {
    mocks.files.get.mockReturnValue(filesWith(serializeRequirements(doc([item('K-1', 'usulan')]))));
    mocks.sendBlock.mockReturnValue('project.readonly.send');

    await expect(agreeRequirements()).resolves.toBe(false);
    expect(mocks.sendBlock).toHaveBeenCalledWith('build');
    expect(mocks.saveFileContent).not.toHaveBeenCalled();
  });
});

describe('initialChatMode', () => {
  const call = (type: string) => ({ type, toolCallId: 'c1', state: 'output-available', input: {}, output: {} });
  const msg = (role: 'user' | 'assistant', parts: unknown[]) => ({ id: role, role, parts }) as never;

  it('reopens an interview when the last assistant message called requirements_update', () => {
    expect(
      initialChatMode([
        msg('user', [{ type: 'text', text: 'hi' }]),
        msg('assistant', [{ type: 'text', text: 'Siapa penggunanya?' }, call('tool-requirements_update')]),
        msg('user', [{ type: 'text', text: 'Staf gudang' }]),
      ]),
    ).toBe('interview');
  });

  it('starts in build otherwise: no messages, or a later assistant message without the tool', () => {
    expect(initialChatMode([])).toBe('build');
    expect(
      initialChatMode([
        msg('assistant', [call('tool-requirements_update')]),
        msg('assistant', [{ type: 'text', text: 'Selesai' }, call('tool-agent_plan')]),
      ]),
    ).toBe('build');
  });
});
