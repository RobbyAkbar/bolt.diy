import { describe, expect, it, vi } from 'vitest';
import { getFs } from './useGit';
import type { Runtime } from '~/lib/runtime-adapter';

// WebContainer's fs rejects with a bare Error whose errno lives only in the message.
const webcontainerError = (message: string) => new Error(message);

function fsOver(fs: Partial<Runtime['fs']>) {
  return getFs({ workdir: '/home/project', fs } as unknown as Runtime, { current: {} }).promises;
}

describe('useGit getFs', () => {
  it('gives message-only ENOENT errors a code so isomorphic-git treats missing files as absent', async () => {
    const fs = fsOver({
      readFile: vi
        .fn()
        .mockRejectedValue(
          webcontainerError("ENOENT: no such file or directory, open '/home/project/.git/packed-refs'"),
        ),
    });

    await expect(fs.readFile('/home/project/.git/packed-refs', { encoding: 'utf8' })).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('keeps an existing code and leaves errors without an errno prefix alone', async () => {
    const coded = Object.assign(new Error('EISDIR: illegal operation'), { code: 'EISDIR' });
    const plain = new Error('boom');
    const fs = fsOver({ readFile: vi.fn().mockRejectedValueOnce(coded).mockRejectedValueOnce(plain) });

    await expect(fs.readFile('/home/project/a', {})).rejects.toBe(coded);
    await expect(fs.readFile('/home/project/b', {})).rejects.toBe(plain);
    expect('code' in plain).toBe(false);
  });

  it('stats the workdir itself as a directory (git checkout walks it as `<workdir>/.`)', async () => {
    const fs = fsOver({ readdir: vi.fn().mockResolvedValue([]) });

    for (const path of ['/home/project/.', '/home/project']) {
      expect((await fs.stat(path)).isDirectory()).toBe(true);
    }
  });

  it('applies to the other fs calls isomorphic-git checks codes on', async () => {
    const fs = fsOver({
      rm: vi.fn().mockRejectedValue(webcontainerError("ENOENT: no such file or directory, rm 'x'")),
    });

    await expect(fs.unlink('/home/project/x')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
