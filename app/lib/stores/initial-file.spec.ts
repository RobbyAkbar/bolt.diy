import { describe, expect, it } from 'vitest';
import type { FileMap } from './files';
import { pickInitialFile } from './initial-file';

const WORK_DIR = '/home/project';
const file = { type: 'file', content: '', isBinary: false } as const;
const folder = { type: 'folder' } as const;

describe('pickInitialFile', () => {
  it('prefers a known entry point over dotfiles listed first', () => {
    const files: FileMap = {
      [`${WORK_DIR}/.gitignore`]: file,
      [`${WORK_DIR}/package.json`]: file,
      [`${WORK_DIR}/src`]: folder,
      [`${WORK_DIR}/src/main.tsx`]: file,
      [`${WORK_DIR}/src/App.tsx`]: file,
    };

    expect(pickInitialFile(files, WORK_DIR)).toBe(`${WORK_DIR}/src/App.tsx`);
  });

  it('falls back to the first visible file, skipping hidden files and lockfiles', () => {
    const files: FileMap = {
      [`${WORK_DIR}/.gitignore`]: file,
      [`${WORK_DIR}/.github/workflows/ci.yml`]: file,
      [`${WORK_DIR}/pnpm-lock.yaml`]: file,
      [`${WORK_DIR}/server.go`]: file,
    };

    expect(pickInitialFile(files, WORK_DIR)).toBe(`${WORK_DIR}/server.go`);
  });

  it('opens a hidden file when it is the only file', () => {
    expect(pickInitialFile({ [`${WORK_DIR}/.env.example`]: file }, WORK_DIR)).toBe(`${WORK_DIR}/.env.example`);
    expect(pickInitialFile({}, WORK_DIR)).toBeUndefined();
  });
});
