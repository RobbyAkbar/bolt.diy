import { describe, expect, it } from 'vitest';
import { readProjectContext } from './project-context';
import type { FileMap } from '~/lib/stores/files';
import { WORK_DIR } from '~/utils/constants';

const key = `${WORK_DIR}/.rakit/rules.md`;

describe('readProjectContext', () => {
  it('sends the rules file content', () => {
    expect(readProjectContext({ [key]: { type: 'file', content: '# Aturan', isBinary: false } })).toEqual({
      projectContext: { rules: '# Aturan' },
      oversize: false,
    });
  });

  it('sends nothing for a missing, blank, binary file or a folder of that name', () => {
    for (const files of [
      {},
      { [key]: { type: 'file', content: '  ', isBinary: false } },
      { [key]: { type: 'file', content: 'x', isBinary: true } },
      { [key]: { type: 'folder' } },
    ]) {
      expect(readProjectContext(files as FileMap)).toEqual({ oversize: false });
    }
  });

  it('an oversize file is reported, never sent', () => {
    const r = readProjectContext({ [key]: { type: 'file', content: 'é'.repeat(8193), isBinary: false } });
    expect(r).toEqual({ oversize: true });
  });
});
