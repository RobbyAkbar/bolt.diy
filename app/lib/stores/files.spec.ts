import { afterEach, expect, it, vi } from 'vitest';
import { FilesStore } from './files';
import { t } from '~/lib/i18n';
import type { Runtime, RuntimeWatchEvent } from '~/lib/runtime-adapter';

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('react-toastify', () => ({ toast }));

afterEach(() => {
  toast.error.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('publishes a watcher burst once and ignores unchanged file events', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('self', globalThis);

  let emit!: (events: RuntimeWatchEvent[]) => void;

  const watchPaths = vi.fn((_options, listener: typeof emit) => {
    emit = listener;
  });

  const container = { workdir: '/home/project', watchPaths } as unknown as Runtime;
  const store = new FilesStore(Promise.resolve(container));
  await Promise.resolve();

  const onChange = vi.fn();
  const unsubscribe = store.files.listen(onChange);
  const folder = '/home/project/src';
  const nestedFile = folder + '/index.ts';
  const sibling = '/home/project/src-utils.ts';
  const buffer = new TextEncoder().encode('export {};');

  const event = (type: RuntimeWatchEvent['type'], path: string, content?: Uint8Array): RuntimeWatchEvent => ({
    type,
    path,
    buffer: content,
  });

  emit([event('add_dir', folder + '/'), event('add_file', nestedFile, buffer)]);
  emit([event('add_file', sibling, buffer)]);
  await vi.advanceTimersByTimeAsync(100);

  expect(onChange).toHaveBeenCalledTimes(1);
  expect(store.filesCount).toBe(2);

  const originalSibling = store.getFile(sibling);

  emit([event('change', nestedFile, buffer), event('add_dir', folder)]);
  await vi.advanceTimersByTimeAsync(100);
  expect(onChange).toHaveBeenCalledTimes(1);

  emit([event('remove_dir', folder), event('remove_file', nestedFile)]);
  await vi.advanceTimersByTimeAsync(100);
  expect(onChange).toHaveBeenCalledTimes(2);
  expect(store.getFileOrFolder(folder)).toBeUndefined();
  expect(store.getFile(nestedFile)).toBeUndefined();
  expect(store.getFile(sibling)).toBe(originalSibling);
  expect(store.filesCount).toBe(1);

  unsubscribe();
});

it('keeps a file whose content was omitted as binary, never as an empty text file', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('self', globalThis);

  let emit!: (events: RuntimeWatchEvent[]) => void;

  const watchPaths = vi.fn((_options, listener: typeof emit) => {
    emit = listener;
  });

  const store = new FilesStore(Promise.resolve({ workdir: '/home/project', watchPaths } as unknown as Runtime));
  await Promise.resolve();

  emit([{ type: 'add_file', path: '/home/project/bin/Npgsql.dll', contentOmitted: true }]);
  await vi.advanceTimersByTimeAsync(100);

  expect(store.getFile('/home/project/bin/Npgsql.dll')).toMatchObject({ content: '', isBinary: true });
});

it('watches the workdir with the same include/exclude rules', async () => {
  vi.stubGlobal('self', globalThis);

  const watchPaths = vi.fn(() => () => undefined);
  new FilesStore(Promise.resolve({ workdir: '/home/project', watchPaths } as unknown as Runtime));

  await vi.waitFor(() =>
    expect(watchPaths).toHaveBeenCalledWith(
      {
        include: ['/home/project/**'],
        exclude: [
          '**/node_modules',
          '**/.git',
          '**/package-lock.json',
          '**/obj',
          '**/bin/Debug',
          '**/bin/Release',
          '**/.rakit-data',
        ],
        includeContent: true,
      },
      expect.any(Function),
    ),
  );
});

it('loads the workspace tree the way the watcher reports it, skipping its excludes and marking nothing modified', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('self', globalThis);

  const dirent = (name: string, dir = false) => ({ name, isFile: () => !dir, isDirectory: () => dir });

  const tree: Record<string, ReturnType<typeof dirent>[]> = {
    '.': [dirent('src', true), dirent('node_modules', true), dirent('.git', true), dirent('package-lock.json')],
    src: [dirent('index.ts'), dirent('logo.png'), dirent('bin', true), dirent('obj', true)],
    'src/bin': [dirent('Debug', true), dirent('cli.js')],
  };
  const bytes: Record<string, Uint8Array> = {
    'src/index.ts': new TextEncoder().encode('export {};'),
    'src/bin/cli.js': new TextEncoder().encode('run();'),
    'src/logo.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0xff, 0xfe]),
  };

  const readFile = vi.fn(async (path: string) => bytes[path]);
  const fs = { readdir: vi.fn(async (dir: string) => tree[dir] ?? []), readFile };
  const container = { workdir: '/home/project', watchPaths: vi.fn(), fs } as unknown as Runtime;
  const store = new FilesStore(Promise.resolve(container));

  await store.loadTree();

  expect(store.files.get()).toEqual({
    '/home/project/src': { type: 'folder' },
    '/home/project/src/index.ts': { type: 'file', content: 'export {};', isBinary: false },
    '/home/project/src/logo.png': { type: 'file', content: '', isBinary: true },
    '/home/project/src/bin': { type: 'folder' },
    '/home/project/src/bin/cli.js': { type: 'file', content: 'run();', isBinary: false },
  });
  expect(fs.readdir).not.toHaveBeenCalledWith('node_modules', expect.anything());
  expect(fs.readdir).not.toHaveBeenCalledWith('src/obj', expect.anything());
  expect(fs.readdir).not.toHaveBeenCalledWith('src/bin/Debug', expect.anything());
  expect(fs.readdir).not.toHaveBeenCalledWith('.git', expect.anything());
  expect(readFile).not.toHaveBeenCalledWith('package-lock.json');
  expect(store.getModifiedFiles()).toBeUndefined();
});

it('lets a failed tree listing reach the caller', async () => {
  vi.stubGlobal('self', globalThis);

  const fs = { readdir: vi.fn(async () => Promise.reject(new Error('gone'))) };

  const store = new FilesStore(
    Promise.resolve({ workdir: '/home/project', watchPaths: vi.fn(), fs } as unknown as Runtime),
  );

  await expect(store.loadTree()).rejects.toThrow('gone');
  expect(store.files.get()).toEqual({});
});

it('drops a tree listing that is no longer current', async () => {
  vi.stubGlobal('self', globalThis);

  const fs = {
    readdir: vi.fn(async () => [{ name: 'a.txt', isFile: () => true, isDirectory: () => false }]),
    readFile: vi.fn(async () => new TextEncoder().encode('a')),
  };

  const store = new FilesStore(
    Promise.resolve({ workdir: '/home/project', watchPaths: vi.fn(), fs } as unknown as Runtime),
  );

  await store.loadTree(() => false);

  expect(fs.readFile).toHaveBeenCalledWith('a.txt');
  expect(store.files.get()).toEqual({});
});

const entry = (name: string, dir = false) => ({ name, isFile: () => !dir, isDirectory: () => dir });

it('skips an entry that vanished during the listing, keeps the rest and reports the listing as incomplete', async () => {
  vi.stubGlobal('self', globalThis);

  const enoent = () => Promise.reject(Object.assign(new Error('No such file or directory'), { code: 'ENOENT' }));

  const tree: Record<string, ReturnType<typeof entry>[]> = {
    '.': [entry('a.txt'), entry('tmp-123.js'), entry('gone', true), entry('b.txt')],
  };
  const fs = {
    readdir: vi.fn(async (dir: string) => (dir === 'gone' ? enoent() : tree[dir])),
    readFile: vi.fn(async (path: string) => (path === 'tmp-123.js' ? enoent() : new TextEncoder().encode(path))),
  };
  const store = new FilesStore(
    Promise.resolve({ workdir: '/home/project', watchPaths: vi.fn(), fs } as unknown as Runtime),
  );

  await expect(store.loadTree()).resolves.toBe(false);

  expect(store.files.get()).toEqual({
    '/home/project/a.txt': { type: 'file', content: 'a.txt', isBinary: false },
    '/home/project/gone': { type: 'folder' },
    '/home/project/b.txt': { type: 'file', content: 'b.txt', isBinary: false },
  });
  expect(toast.error).not.toHaveBeenCalled();
});

it('a clean listing is reported as complete', async () => {
  vi.stubGlobal('self', globalThis);

  const fs = {
    readdir: vi.fn(async () => [entry('a.txt')]),
    readFile: vi.fn(async () => new TextEncoder().encode('a')),
  };
  const store = new FilesStore(
    Promise.resolve({ workdir: '/home/project', watchPaths: vi.fn(), fs } as unknown as Runtime),
  );

  await expect(store.loadTree()).resolves.toBe(true);
});

it('omits the body of a file over 1 MiB, as the watcher does', async () => {
  vi.stubGlobal('self', globalThis);

  const fs = {
    readdir: vi.fn(async () => [entry('dump.sql')]),
    readFile: vi.fn(async () => new Uint8Array(1024 * 1024 + 1).fill(0x61)),
  };
  const store = new FilesStore(
    Promise.resolve({ workdir: '/home/project', watchPaths: vi.fn(), fs } as unknown as Runtime),
  );

  await store.loadTree();

  expect(store.files.get()).toEqual({ '/home/project/dump.sql': { type: 'file', content: '', isBinary: true } });
});

it('a failed listing shows a message and leaves the previous tree', async () => {
  vi.stubGlobal('self', globalThis);

  const fs = {
    readdir: vi.fn(async () => [entry('a.txt')]),
    readFile: vi.fn(async () => new TextEncoder().encode('a')),
  };
  const store = new FilesStore(
    Promise.resolve({ workdir: '/home/project', watchPaths: vi.fn(), fs } as unknown as Runtime),
  );
  await store.loadTree();

  fs.readdir.mockRejectedValueOnce(new Error('Could not reach the remote runtime'));

  await expect(store.loadTree()).rejects.toThrow('Could not reach the remote runtime');
  expect(store.files.get()).toEqual({ '/home/project/a.txt': { type: 'file', content: 'a', isBinary: false } });
  expect(toast.error).toHaveBeenCalledWith(t('project.workspace.listFailed'));
});
