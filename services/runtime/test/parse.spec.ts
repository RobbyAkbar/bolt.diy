import { expect, it } from 'vitest';
import { parseInotifyLine, parseListeningPorts, parseReaddir, resolveProjectPath } from '../src/parse.js';

it('parses LISTEN sockets from /proc/net/tcp', () => {
  const tcp =
    '  sl  local_address rem_address   st\n' +
    '   0: 00000000:1435 00000000:0000 0A\n' +
    '   1: 0100007F:0CEA 00000000:0000 0A\n' +
    '   2: 0100007F:9C40 0100007F:1435 01\n';

  expect(parseListeningPorts(tcp)).toEqual([3306, 5173]);
});

it('parses tcp6 rows and de-duplicates ports', () => {
  const tcp6 =
    '  sl  local_address                         remote_address                        st\n' +
    '   0: 00000000000000000000000000000000:1435 00000000000000000000000000000000:0000 0A\n';

  expect(parseListeningPorts(tcp6 + '   0: 00000000:1435 00000000:0000 0A\n')).toEqual([5173]);
});

it('maps inotifywait events', () => {
  expect(parseInotifyLine('/home/project/src/,CREATE,a.ts')).toEqual({
    type: 'add_file',
    path: '/home/project/src/a.ts',
  });
  expect(parseInotifyLine('/home/project/,CREATE,ISDIR,lib')).toEqual({ type: 'add_dir', path: '/home/project/lib' });
  expect(parseInotifyLine('/home/project/,CLOSE_WRITE,CLOSE,x.ts')).toEqual({
    type: 'change',
    path: '/home/project/x.ts',
  });
  expect(parseInotifyLine('/home/project/,DELETE,x.ts')).toEqual({ type: 'remove_file', path: '/home/project/x.ts' });
  expect(parseInotifyLine('/home/project/,DELETE,ISDIR,lib')).toEqual({
    type: 'remove_dir',
    path: '/home/project/lib',
  });
  expect(parseInotifyLine('/home/project/,MOVED_TO,y.ts')).toEqual({ type: 'add_file', path: '/home/project/y.ts' });
  expect(parseInotifyLine('/home/project/,MOVED_FROM,y.ts')).toEqual({
    type: 'remove_file',
    path: '/home/project/y.ts',
  });
  expect(parseInotifyLine('/home/project/,OPEN,x.ts')).toBeUndefined();
});

it('keeps commas that belong to the file name', () => {
  expect(parseInotifyLine('/home/project/,CREATE,a,b.ts')).toEqual({ type: 'add_file', path: '/home/project/a,b.ts' });
});

it('parses NUL-separated listings with odd names', () => {
  expect(parseReaddir('f a b.ts\0d src\0f "q\'\n.txt\0')).toEqual([
    { name: 'a b.ts', type: 'file' },
    { name: 'src', type: 'dir' },
    { name: '"q\'\n.txt', type: 'file' },
  ]);
});

it('resolves project paths and rejects escapes', () => {
  expect(resolveProjectPath('src/a.ts')).toBe('/home/project/src/a.ts');
  expect(resolveProjectPath('/home/project/a')).toBe('/home/project/a');
  expect(resolveProjectPath('.')).toBe('/home/project');
  expect(() => resolveProjectPath('../etc/passwd')).toThrow();
  expect(() => resolveProjectPath('/etc/passwd')).toThrow();
  expect(() => resolveProjectPath('/home/projectx/a')).toThrow();
  expect(() => resolveProjectPath('a\0b')).toThrow();
});
