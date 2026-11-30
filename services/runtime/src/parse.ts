import path from 'node:path/posix';

export const WORKDIR = '/home/project';

export { parseListeningPorts } from './runner/rakit-run.js';

export type WatchEventType = 'change' | 'add_file' | 'remove_file' | 'add_dir' | 'remove_dir';

/** One line of `inotifywait --format '%w,%e,%f'`. %w ends with '/', %e is a comma list of upper-case flags. */
export function parseInotifyLine(line: string): { type: WatchEventType; path: string } | undefined {
  const match = /^(.*?\/),([A-Z_]+(?:,[A-Z_]+)*),(.*)$/.exec(line);

  if (!match) {
    return undefined;
  }

  const [, dir, flagList, name] = match;
  const flags = new Set(flagList.split(','));
  const isDir = flags.has('ISDIR');
  const full = path.join(dir, name);

  if (flags.has('CREATE') || flags.has('MOVED_TO')) {
    return { type: isDir ? 'add_dir' : 'add_file', path: full };
  }

  if (flags.has('DELETE') || flags.has('MOVED_FROM')) {
    return { type: isDir ? 'remove_dir' : 'remove_file', path: full };
  }

  if (flags.has('CLOSE_WRITE')) {
    return { type: 'change', path: full };
  }

  return undefined;
}

/** Output of `find <dir> -mindepth 1 -maxdepth 1 -printf '%y %f\0'`. */
export function parseReaddir(out: string): { name: string; type: 'file' | 'dir' }[] {
  return out
    .split('\0')
    .filter(Boolean)
    .map((entry) => ({ name: entry.slice(2), type: entry[0] === 'd' ? 'dir' : 'file' }));
}

/** Absolute path inside the project; throws for anything that would leave it. */
export function resolveProjectPath(input: string): string {
  if (input.includes('\0')) {
    throw new Error('Invalid path');
  }

  const resolved = path.resolve(WORKDIR, input);

  if (resolved !== WORKDIR && !resolved.startsWith(WORKDIR + '/')) {
    throw new Error(`Path must stay inside ${WORKDIR}: ${input}`);
  }

  return resolved;
}
