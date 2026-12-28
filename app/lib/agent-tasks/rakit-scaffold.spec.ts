import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RAKIT_FILES, scaffoldRakit } from './rakit-scaffold';
import { workbenchStore } from '~/lib/stores/workbench';
import { WORK_DIR } from '~/utils/constants';

vi.mock('~/lib/stores/workbench', async () => {
  const { map } = await import('nanostores');

  return { workbenchStore: { files: map({}), loadTree: vi.fn(async () => true), createFile: vi.fn(async () => true) } };
});

const file = { type: 'file' as const, content: 'mine', isBinary: false };
const written = () => vi.mocked(workbenchStore.createFile).mock.calls.map(([path]) => path);

beforeEach(() => {
  vi.clearAllMocks();
  workbenchStore.files.set({});
});

describe('scaffoldRakit', () => {
  it('an empty workspace gets the four files', async () => {
    const paths = await scaffoldRakit();
    expect([...paths].sort()).toEqual(Object.keys(RAKIT_FILES).sort());
    expect(workbenchStore.createFile).toHaveBeenCalledTimes(4);

    for (const path of paths) {
      expect(workbenchStore.createFile).toHaveBeenCalledWith(
        `${WORK_DIR}/${path}`,
        RAKIT_FILES[path as keyof typeof RAKIT_FILES],
      );
    }

    // The overview hides the offer, so it must come last: a failure before it leaves the button to retry with.
    expect(written().at(-1)).toBe(`${WORK_DIR}/.rakit/overview.md`);
  });

  it('the JSON templates are version 1', () => {
    expect(JSON.parse(RAKIT_FILES['.rakit/run.json'])).toEqual({ version: 1, setup: [], processes: [] });
    expect(JSON.parse(RAKIT_FILES['.rakit/gates.json'])).toEqual({ version: 1, gates: [] });
  });

  it('never overwrites an existing file', async () => {
    workbenchStore.files.setKey(`${WORK_DIR}/.rakit/rules.md`, file);

    const paths = await scaffoldRakit();
    expect(paths).toHaveLength(3);
    expect(paths).not.toContain('.rakit/rules.md');
    expect(written()).not.toContain(`${WORK_DIR}/.rakit/rules.md`);
  });

  it('looks at the sandbox first: a file the tree had not listed yet is kept', async () => {
    vi.mocked(workbenchStore.loadTree).mockImplementationOnce(async () => {
      workbenchStore.files.setKey(`${WORK_DIR}/.rakit/run.json`, file);
      return true;
    });

    expect(await scaffoldRakit()).not.toContain('.rakit/run.json');
  });

  it('a listing that fails writes nothing', async () => {
    vi.mocked(workbenchStore.loadTree).mockRejectedValueOnce(new Error('no sandbox'));

    await expect(scaffoldRakit()).rejects.toThrow('no sandbox');
    expect(workbenchStore.createFile).not.toHaveBeenCalled();
  });
});
