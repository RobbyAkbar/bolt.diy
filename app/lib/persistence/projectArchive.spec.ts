import { describe, expect, it } from 'vitest';
import {
  MAX_BINARY_FILE,
  MAX_GIT_ARCHIVE,
  captureGitArchive,
  fillBinaryContents,
  gitStateHash,
  restoreGitArchive,
} from './projectArchive';
import { RuntimeUnavailableError } from '~/lib/runtime-adapter/remote';
import type { RuntimeDirent, RuntimeFs } from '~/lib/runtime-adapter/types';
import type { FileMap } from '~/lib/stores/files';

const WORKDIR = '/home/project';

/**
 * In-memory RuntimeFs: paths are relative to the workdir ('.' is the workdir), directories are implied by file paths.
 * `missingDir: 'empty'` makes readdir of a missing dir return [] instead of throwing; `failWriteAt` makes the Nth
 * writeFile call throw.
 */
function memoryFs(
  initial: Record<string, string | Uint8Array> = {},
  { missingDir = 'throw', failWriteAt }: { missingDir?: 'throw' | 'empty'; failWriteAt?: number } = {},
) {
  let writes = 0;

  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>();
  const encoder = new TextEncoder();

  const addDirs = (path: string) => {
    const parts = path.split('/');

    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join('/'));
    }
  };

  const put = (path: string, data: string | Uint8Array) => {
    files.set(path, typeof data === 'string' ? encoder.encode(data) : data);
    addDirs(path);
  };

  for (const [path, data] of Object.entries(initial)) {
    put(path, data);
  }

  const fs = {
    async readFile(path: string, encoding?: string) {
      const bytes = files.get(path);

      if (!bytes) {
        throw new Error(`ENOENT: ${path}`);
      }

      return encoding ? new TextDecoder().decode(bytes) : bytes;
    },
    async writeFile(path: string, data: string | Uint8Array) {
      if (++writes === failWriteAt) {
        throw new Error('write failed');
      }

      put(path, data);
    },
    async mkdir(path: string) {
      addDirs(`${path}/x`);
    },
    async readdir(path: string, options?: { withFileTypes: true }) {
      const prefix = path === '.' ? '' : `${path}/`;

      if (path !== '.' && !dirs.has(path)) {
        if (missingDir === 'empty') {
          return [];
        }

        throw new Error(`ENOENT: ${path}`);
      }

      const names = new Map<string, boolean>();

      for (const key of [...files.keys(), ...dirs]) {
        if (key.startsWith(prefix)) {
          const name = key.slice(prefix.length).split('/')[0];
          names.set(name, dirs.has(`${prefix}${name}`));
        }
      }

      if (!options) {
        return [...names.keys()];
      }

      return [...names].map(([name, isDir]): RuntimeDirent => ({
        name,
        isDirectory: () => isDir,
        isFile: () => !isDir,
      }));
    },
    async rm(path: string) {
      for (const key of [...files.keys()]) {
        if (key === path || key.startsWith(`${path}/`)) {
          files.delete(key);
        }
      }

      for (const key of [...dirs]) {
        if (key === path || key.startsWith(`${path}/`)) {
          dirs.delete(key);
        }
      }
    },
  } as unknown as RuntimeFs;

  return { fs, files };
}

const binary = (): FileMap[string] => ({ type: 'file', content: '', isBinary: true });
const text = (content: string): FileMap[string] => ({ type: 'file', content, isBinary: false });

const gitRepo = {
  '.git/HEAD': 'ref: refs/heads/main\n',
  '.git/refs/heads/main': 'aaaaaaaa\n',
  '.git/objects/aa/aaaaaa': new Uint8Array([1, 2, 3, 250]),
  '.git/index': new Uint8Array([9, 9]),
  'src/app.ts': 'console.log(1)',
};

describe('projectArchive', () => {
  it('fillBinaryContents base64-encodes binary files and leaves text files alone', async () => {
    const { fs } = memoryFs({ 'img/logo.png': new Uint8Array([0, 255, 128]), 'a.txt': 'hi' });

    const input: FileMap = {
      [`${WORKDIR}/img/logo.png`]: binary(),
      [`${WORKDIR}/a.txt`]: text('hi'),
      [`${WORKDIR}/img`]: { type: 'folder' },
    };

    const { files, skipped } = await fillBinaryContents(input, fs, WORKDIR);

    expect(skipped).toEqual([]);
    expect(files[`${WORKDIR}/img/logo.png`]).toMatchObject({ isBinary: true, content: 'AP+A' });
    expect(files[`${WORKDIR}/a.txt`]).toBe(input[`${WORKDIR}/a.txt`]);
    expect(input[`${WORKDIR}/img/logo.png`]).toMatchObject({ content: '' }); // store not mutated
  });

  it('fillBinaryContents skips a file over 5 MB and stops past 100 MB total, listing skipped paths', async () => {
    const big = new Uint8Array(MAX_BINARY_FILE + 1);
    const chunk = new Uint8Array(MAX_BINARY_FILE); // 20 of these fill the 100 MB total exactly
    const initial: Record<string, Uint8Array> = { 'big.bin': big };
    const input: FileMap = { [`${WORKDIR}/big.bin`]: binary() };

    for (let i = 0; i < 21; i++) {
      initial[`c${String(i).padStart(2, '0')}.bin`] = chunk;
      input[`${WORKDIR}/c${String(i).padStart(2, '0')}.bin`] = binary();
    }

    const { fs } = memoryFs(initial);
    const { files, skipped } = await fillBinaryContents(input, fs, WORKDIR);

    expect(skipped).toEqual([`${WORKDIR}/big.bin`, `${WORKDIR}/c20.bin`]);
    expect((files[`${WORKDIR}/c19.bin`] as { content: string }).content).not.toBe('');
    expect((files[`${WORKDIR}/c20.bin`] as { content: string }).content).toBe('');
  });

  it('a sandbox that does not answer is an error, not missing files: nothing is skipped and no hash is made up', async () => {
    const down = () => Promise.reject(new RuntimeUnavailableError('Internal error'));
    const fs = { readFile: down, readdir: down } as unknown as RuntimeFs;

    await expect(fillBinaryContents({ [`${WORKDIR}/logo.png`]: binary() }, fs, WORKDIR)).rejects.toBeInstanceOf(
      RuntimeUnavailableError,
    );
    await expect(gitStateHash(fs, WORKDIR)).rejects.toBeInstanceOf(RuntimeUnavailableError);
  });

  it('captureGitArchive returns null without .git', async () => {
    const { fs } = memoryFs({ 'src/app.ts': 'x' });

    expect(await captureGitArchive(fs, WORKDIR)).toBeNull();
    expect(await gitStateHash(fs, WORKDIR)).toBeNull();
  });

  it('captureGitArchive returns tooLarge with the state hash above 50 MB', async () => {
    // Random bytes do not compress, so the zip stays above the cap.
    const noise = new Uint8Array(MAX_GIT_ARCHIVE + 1024);

    for (let i = 0; i < noise.length; i += 65536) {
      crypto.getRandomValues(noise.subarray(i, i + 65536));
    }

    const { fs } = memoryFs({ ...gitRepo, '.git/objects/pack/big.pack': noise });

    expect(await captureGitArchive(fs, WORKDIR)).toEqual({ tooLarge: true, hash: await gitStateHash(fs, WORKDIR) });
  }, 30_000); // deflating 50 MB takes ~3 s alone, longer under the full parallel suite

  it('capture then restore recreates .git/HEAD and refs byte-identical', async () => {
    const source = memoryFs(gitRepo);
    const archive = await captureGitArchive(source.fs, WORKDIR);

    if (!archive || 'tooLarge' in archive) {
      throw new Error('expected an archive');
    }

    expect(archive.hash).toBe(await gitStateHash(source.fs, WORKDIR));

    const target = memoryFs({ 'src/app.ts': 'console.log(1)' });

    expect(await restoreGitArchive(target.fs, WORKDIR, archive.bytes)).toBe(true);

    for (const path of Object.keys(gitRepo).filter((p) => p.startsWith('.git/'))) {
      expect(target.files.get(path)).toEqual(source.files.get(path));
    }

    expect(await gitStateHash(target.fs, WORKDIR)).toBe(archive.hash);
  });

  it('gitStateHash changes when a ref changes and not when a working file changes', async () => {
    const { fs } = memoryFs(gitRepo);
    const before = await gitStateHash(fs, WORKDIR);

    await fs.writeFile('src/app.ts', 'console.log(2)');
    expect(await gitStateHash(fs, WORKDIR)).toBe(before);

    await fs.writeFile('.git/refs/heads/main', 'bbbbbbbb\n');
    expect(await gitStateHash(fs, WORKDIR)).not.toBe(before);
  });

  it('works when readdir of a missing path returns [] instead of throwing', async () => {
    const archive = await captureGitArchive(memoryFs(gitRepo).fs, WORKDIR);

    if (!archive || 'tooLarge' in archive) {
      throw new Error('expected an archive');
    }

    const target = memoryFs({ 'src/app.ts': 'x' }, { missingDir: 'empty' });

    expect(await captureGitArchive(target.fs, WORKDIR)).toBeNull();
    expect(await restoreGitArchive(target.fs, WORKDIR, archive.bytes)).toBe(true);
    expect(target.files.get('.git/HEAD')).toEqual(new TextEncoder().encode(gitRepo['.git/HEAD']));
  });

  it('restoreGitArchive removes a partly written .git when a write fails', async () => {
    const archive = await captureGitArchive(memoryFs(gitRepo).fs, WORKDIR);

    if (!archive || 'tooLarge' in archive) {
      throw new Error('expected an archive');
    }

    const target = memoryFs({ 'src/app.ts': 'x' }, { failWriteAt: 3 });

    await expect(restoreGitArchive(target.fs, WORKDIR, archive.bytes)).rejects.toThrow('write failed');
    expect([...target.files.keys()]).toEqual(['src/app.ts']);
    expect(await gitStateHash(target.fs, WORKDIR)).toBeNull();
  });

  it('restoreGitArchive does nothing when .git already exists', async () => {
    const archive = await captureGitArchive(memoryFs(gitRepo).fs, WORKDIR);

    if (!archive || 'tooLarge' in archive) {
      throw new Error('expected an archive');
    }

    const target = memoryFs({ '.git/HEAD': 'ref: refs/heads/other\n' });
    const before = new Map(target.files);

    expect(await restoreGitArchive(target.fs, WORKDIR, archive.bytes)).toBe(false);
    expect(target.files).toEqual(before);
  });
});
