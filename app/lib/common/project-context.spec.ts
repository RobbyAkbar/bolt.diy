import { describe, expect, it } from 'vitest';
import { readProjectContext } from './project-context';
import { serializeRequirements, type Requirements } from './requirements';
import type { FileMap } from '~/lib/stores/files';
import { WORK_DIR } from '~/utils/constants';

const key = `${WORK_DIR}/.rakit/rules.md`;

describe('readProjectContext', () => {
  it('sends the rules file content', () => {
    expect(readProjectContext({ [key]: { type: 'file', content: '# Aturan', isBinary: false } })).toEqual({
      projectContext: { rules: '# Aturan' },
      oversize: false,
      requirementsInvalid: false,
    });
  });

  it('sends nothing for a missing, blank, binary file or a folder of that name', () => {
    for (const files of [
      {},
      { [key]: { type: 'file', content: '  ', isBinary: false } },
      { [key]: { type: 'file', content: 'x', isBinary: true } },
      { [key]: { type: 'folder' } },
    ]) {
      expect(readProjectContext(files as FileMap)).toEqual({ oversize: false, requirementsInvalid: false });
    }
  });

  it('an oversize file is reported, never sent', () => {
    const r = readProjectContext({ [key]: { type: 'file', content: 'é'.repeat(8193), isBinary: false } });
    expect(r).toEqual({ oversize: true, requirementsInvalid: false });
  });
});

describe('readProjectContext requirements', () => {
  const reqKey = `${WORK_DIR}/.rakit/requirements.json`;

  const doc: Requirements = {
    version: 1,
    summary: 'Gudang',
    users: [],
    items: [],
    data: [],
    screens: [],
    outOfScope: [],
    openQuestions: [],
  };

  const file = (content: string) => ({ [reqKey]: { type: 'file', content, isBinary: false } }) as FileMap;

  it('sends a valid requirements file', () => {
    expect(readProjectContext(file(serializeRequirements(doc))).projectContext).toEqual({ requirements: doc });
  });

  it('flags a broken file and sends no requirements', () => {
    expect(readProjectContext(file('{'))).toEqual({ oversize: false, requirementsInvalid: true });
  });

  it('does not send an oversize valid file', () => {
    const big = {
      ...doc,
      summary: 'x',
      items: Array.from({ length: 40 }, (_, n) => ({
        id: `K-${n + 1}`,
        title: 't',
        story: 'é'.repeat(300),
        acceptance: Array(10).fill('é'.repeat(150)),
        priority: 'wajib' as const,
        status: 'usulan' as const,
        origin: 'wawancara' as const,
      })),
    };

    const r = readProjectContext(file(serializeRequirements(big)));
    expect(r.projectContext).toBeUndefined();
    expect(r.oversize).toBe(false);
    expect(r.requirementsInvalid).toBe(true);
  });

  it('still sends the rules when the requirements file is unusable', () => {
    const files = { ...file('{'), [key]: { type: 'file', content: '# Aturan', isBinary: false } } as FileMap;
    expect(readProjectContext(files)).toEqual({
      projectContext: { rules: '# Aturan' },
      oversize: false,
      requirementsInvalid: true,
    });
  });
});
