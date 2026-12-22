import type { SandboxProvider } from './provider.js';

export type GitAuthor = { name: string; email: string };
export type GitRequest =
  | { op: 'status' }
  | { op: 'log'; limit?: number }
  | { op: 'show'; sha: string }
  | { op: 'commit'; message: string; author: GitAuthor }
  | { op: 'restore'; sha: string; author: GitAuthor };
export type GitCommit = { sha: string; subject: string; authorName: string; at: string };
export type GitResult =
  | { op: 'status'; initialized: boolean; head: string | null; dirty: boolean }
  | { op: 'log'; commits: GitCommit[] }
  | { op: 'show'; files: { path: string; status: string }[]; truncated: boolean }
  | { op: 'commit'; committed: boolean; head: string | null }
  | { op: 'restore'; restored: boolean; head: string };

/** An invalid request or an unknown sha: the caller's fault (HTTP 400). */
export class GitRequestError extends Error {}

const WORKDIR = '/home/project';
const MAX_OUTPUT = 1024 * 1024;
const MAX_FILES = 500;
/** Wall-clock budget of one runGit call, all of its commands together. */
export const GIT_DEADLINE_MS = 90_000;
const GIT = ['git', '-c', 'core.hooksPath=/dev/null', '-c', `safe.directory=${WORKDIR}`];
const EXCLUDE_MARKER = '# rakit defaults';
const DEFAULT_EXCLUDES = [
  EXCLUDE_MARKER,
  'node_modules/',
  'dist/',
  'build/',
  '.next/',
  '.venv/',
  'venv/',
  '__pycache__/',
  'target/',
  'obj/',
  '.rakit/cache/',
];
// Appends the default list once; a repository made before the marker existed gets it on its next commit.
const ENSURE_EXCLUDES = `mkdir -p .git/info && { grep -qxF '${EXCLUDE_MARKER}' .git/info/exclude 2>/dev/null || cat >> .git/info/exclude; }`;
const SHA = /^[0-9a-f]{7,40}$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g;

const fail = (message: string): never => {
  throw new GitRequestError(message);
};

type Run = { code: number; out: string };

/** A short, single-line error: git output can be long and is logged, so only its first line goes in. */
const failed = (what: string, r: Run) =>
  new Error(`git ${what} failed (exit ${r.code}): ${r.out.split('\n')[0].replace(CONTROL, '').slice(0, 200)}`);

/** rev-parse output with stderr merged in: the sha is the last line, and only a full sha counts. */
const shaLine = (r: Run) => {
  const last = r.code === 0 ? r.out.split('\n').at(-1)!.trim() : '';

  return FULL_SHA.test(last) ? last : null;
};

const nestedRepo = (path: string | undefined) =>
  new GitRequestError(
    `Folder "${(path ?? '').replace(CONTROL, '').slice(0, 100) || '.'}" punya repositori git sendiri, jadi isinya tidak bisa disimpan sebagai versi. Hapus folder .git di dalamnya, lalu simpan lagi.`,
  );

const clean = (value: unknown, max: number, what: string, { strip = '' } = {}) => {
  let text = typeof value === 'string' ? value.replace(CONTROL, '') : '';

  if (strip) {
    text = text.replace(/[<>]/g, '');
  }

  text = text.trim();

  // A leading '-' would read as an option once it sits in `-c user.name=…` style arguments of other tools.
  return text && text.length <= max && !(strip && text.startsWith('-')) ? text : fail(`${what} is invalid`);
};

const author = (value: any): GitAuthor =>
  value && typeof value === 'object'
    ? { name: clean(value.name, 100, 'author name', { strip: '<>' }),
        email: clean(value.email, 100, 'author email', { strip: '<>' }) }
    : fail('author is required');

const shaOf = (value: unknown) => {
  const sha = typeof value === 'string' ? value.toLowerCase() : '';

  return SHA.test(sha) ? sha : fail('sha is invalid');
};

export function parseGitRequest(body: unknown): GitRequest {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  switch (b.op) {
    case 'status':
      return { op: 'status' };
    case 'log': {
      if (b.limit !== undefined && !(Number.isInteger(b.limit) && (b.limit as number) >= 1 && (b.limit as number) <= 100)) {
        fail('limit must be 1..100');
      }

      return b.limit === undefined ? { op: 'log' } : { op: 'log', limit: b.limit as number };
    }
    case 'show':
      return { op: 'show', sha: shaOf(b.sha) };
    case 'commit': {
      // One line only: a newline is refused, not silently merged into the subject.
      if (typeof b.message !== 'string' || /[\r\n]/.test(b.message)) {
        fail('message must be a single line');
      }

      return { op: 'commit', message: clean(b.message, 200, 'message'), author: author(b.author) };
    }
    case 'restore':
      return { op: 'restore', sha: shaOf(b.sha), author: author(b.author) };
    default:
      return fail('unknown op');
  }
}

export async function runGit(
  provider: Pick<SandboxProvider, 'exec'>,
  id: string,
  request: GitRequest,
  { deadlineMs = GIT_DEADLINE_MS } = {},
): Promise<GitResult> {
  const deadline = Date.now() + deadlineMs;

  /** Runs one command; a non-zero exit is a result, output beyond 1 MiB or the deadline is an error. */
  async function exec(argv: string[], stdin?: string): Promise<Run> {
    if (Date.now() >= deadline) {
      throw new Error('git timed out');
    }

    const session = await provider.exec(id, argv, { cwd: WORKDIR, stdin: stdin !== undefined });
    const chunks: Uint8Array[] = [];
    let size = 0;
    let killed = false;
    const stop = () => {
      if (!killed) {
        killed = true;
        session.kill().catch(() => undefined);
      }
    };
    let overflow!: (error: Error) => void;
    const tooBig = new Promise<never>((_, reject) => (overflow = reject));
    session.onData((chunk) => {
      size += chunk.length;

      if (size > MAX_OUTPUT) {
        overflow(new Error(`git output is larger than ${MAX_OUTPUT} bytes`));
        stop();
      } else {
        chunks.push(chunk);
      }
    });

    if (stdin !== undefined) {
      session.write(stdin);
      session.end();
    }

    tooBig.catch(() => undefined);

    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((r) => (timer = setTimeout(() => r('timeout'), deadline - Date.now())));
    let code: number | 'timeout';

    try {
      code = await Promise.race([session.exit, tooBig, timedOut]);
    } finally {
      clearTimeout(timer);
    }

    if (code === 'timeout') {
      stop();
      throw new Error('git timed out');
    }

    if (size > MAX_OUTPUT) {
      throw new Error(`git output is larger than ${MAX_OUTPUT} bytes`);
    }

    return { code, out: Buffer.concat(chunks).toString('utf8').trim() };
  }

  const git = (args: string[]) => exec([...GIT, ...args]);
  const initialized = async () => (await git(['rev-parse', '--git-dir'])).code === 0;
  const headOf = async () => shaLine(await git(['rev-parse', '--verify', '--quiet', 'HEAD']));
  const staged = async () => {
    const exclude = await exec(['sh', '-c', ENSURE_EXCLUDES], `\n${DEFAULT_EXCLUDES.join('\n')}\n`);

    // Without the exclude list the commit would take in node_modules for good.
    if (exclude.code !== 0) {
      throw failed('exclude', exclude);
    }

    const add = await git(['add', '-A']);
    let nested: string | undefined | false = false;

    if (add.code !== 0) {
      if (!/does not have a commit checked out|embedded git repository/i.test(add.out)) {
        throw failed('add', add);
      }

      nested = /'([^']*)'/.exec(add.out)?.[1].replace(/\/+$/, '');
    } else {
      const files = await git(['-c', 'core.quotePath=false', 'ls-files', '--stage']);

      if (files.code !== 0) {
        throw failed('ls-files', files);
      }

      // Mode 160000 is a gitlink: a folder with its own repository, whose files would not be saved.
      const gitlink = files.out.split('\n').find((line) => line.startsWith('160000 '));
      nested = gitlink === undefined ? false : gitlink.split('\t')[1];
    }

    if (nested !== false) {
      await git(['reset', '-q']);
      throw nestedRepo(nested);
    }

    const diff = await git(['diff', '--cached', '--quiet']);

    if (diff.code > 1) {
      throw failed('diff', diff);
    }

    return diff.code === 1;
  };
  const commit = async (message: string, who: GitAuthor) => {
    const r = await git([
      '-c', 'gc.auto=64', '-c', 'gc.autoDetach=false',
      '-c', `user.name=${who.name}`, '-c', `user.email=${who.email}`,
      'commit', '-m', message,
    ]);

    if (r.code !== 0) {
      throw failed('commit', r);
    }
  };
  const resolve = async (sha: string) =>
    shaLine(await git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`])) ?? fail('unknown version');

  switch (request.op) {
    case 'status': {
      if (!(await initialized())) {
        return { op: 'status', initialized: false, head: null, dirty: false };
      }

      return {
        op: 'status',
        initialized: true,
        head: await headOf(),
        dirty: (await git(['status', '--porcelain'])).out !== '',
      };
    }

    case 'log': {
      if (!(await initialized())) {
        return { op: 'log', commits: [] };
      }

      const r = await git(['log', '-n', String(request.limit ?? 50), '--format=%H%x1f%s%x1f%an%x1f%aI']);

      // No commit yet makes git log fail; that is an empty history, not an error.
      const commits = (r.code === 0 && r.out ? r.out.split('\n') : [])
        .map((line) => line.split('\x1f'))
        .filter((f) => f.length === 4 && FULL_SHA.test(f[0]))
        .map(([sha, subject, authorName, at]) => ({ sha, subject, authorName, at }));

      return { op: 'log', commits };
    }

    case 'show': {
      const sha = await resolve(request.sha);
      const r = await git(['-c', 'core.quotePath=false', 'show', '--name-status', '--format=', sha]);

      if (r.code !== 0) {
        throw failed('show', r);
      }

      const files = r.out
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const parts = line.split('\t');

          return { status: parts[0], path: parts.at(-1)! };
        });

      return { op: 'show', files: files.slice(0, MAX_FILES), truncated: files.length > MAX_FILES };
    }

    case 'commit': {
      if (!(await initialized())) {
        const init = await git(['init', '-b', 'main']);

        if (init.code !== 0) {
          throw failed('init', init);
        }
      }

      if (!(await staged())) {
        return { op: 'commit', committed: false, head: await headOf() };
      }

      await commit(request.message, request.author);

      return { op: 'commit', committed: true, head: await headOf() };
    }

    case 'restore': {
      const sha = await resolve(request.sha);

      if ((await git(['status', '--porcelain'])).out !== '' && (await staged())) {
        await commit('Otomatis sebelum mengembalikan versi', request.author);
      }

      const same = (await git(['rev-parse', `${sha}^{tree}`])).out === (await git(['rev-parse', 'HEAD^{tree}'])).out;

      if (!same) {
        const r = await git(['read-tree', '--reset', '-u', sha]);

        if (r.code !== 0) {
          throw failed('read-tree', r);
        }

        await commit(`Kembali ke versi ${sha.slice(0, 7)}`, request.author);
      }

      const head = await headOf();

      if (!head) {
        throw new Error('git restore left no valid head');
      }

      return { op: 'restore', restored: !same, head };
    }
  }
}
