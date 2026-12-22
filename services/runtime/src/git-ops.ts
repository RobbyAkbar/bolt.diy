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
const GIT = ['git', '-c', 'core.hooksPath=/dev/null', '-c', `safe.directory=${WORKDIR}`];
const DEFAULT_EXCLUDES = [
  'node_modules/',
  'dist/',
  'build/',
  '.next/',
  '.venv/',
  'venv/',
  '__pycache__/',
  'target/',
  'bin/',
  'obj/',
  '.rakit/cache/',
];
const SHA = /^[0-9a-f]{7,40}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g;

const fail = (message: string): never => {
  throw new GitRequestError(message);
};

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
): Promise<GitResult> {
  /** Runs one command; a non-zero exit is a result, output beyond 1 MiB is an error. */
  async function exec(argv: string[], stdin?: string) {
    const session = await provider.exec(id, argv, { cwd: WORKDIR, stdin: stdin !== undefined });
    const chunks: Uint8Array[] = [];
    let size = 0;
    let overflow!: (error: Error) => void;
    const tooBig = new Promise<never>((_, reject) => (overflow = reject));
    session.onData((chunk) => {
      size += chunk.length;

      if (size > MAX_OUTPUT) {
        overflow(new Error(`git output is larger than ${MAX_OUTPUT} bytes`));
        session.kill().catch(() => undefined);
      } else {
        chunks.push(chunk);
      }
    });

    if (stdin !== undefined) {
      session.write(stdin);
      session.end();
    }

    tooBig.catch(() => undefined);

    const code = await Promise.race([session.exit, tooBig]);

    if (size > MAX_OUTPUT) {
      throw new Error(`git output is larger than ${MAX_OUTPUT} bytes`);
    }

    return { code, out: Buffer.concat(chunks).toString('utf8').trim() };
  }

  const git = (args: string[], who?: GitAuthor) =>
    exec([...GIT, ...(who ? ['-c', `user.name=${who.name}`, '-c', `user.email=${who.email}`] : []), ...args]);
  const initialized = async () => (await git(['rev-parse', '--git-dir'])).code === 0;
  const headOf = async () => {
    const r = await git(['rev-parse', '--verify', '--quiet', 'HEAD']);

    return r.code === 0 && r.out ? r.out : null;
  };
  const staged = async () => {
    const add = await git(['add', '-A']);

    if (add.code !== 0) {
      throw new Error(`git add failed: ${add.out}`);
    }

    const diff = await git(['diff', '--cached', '--quiet']);

    if (diff.code > 1) {
      throw new Error(`git diff failed: ${diff.out}`);
    }

    return diff.code === 1;
  };
  const commit = async (message: string, who: GitAuthor) => {
    const r = await git(['commit', '-m', message], who);

    if (r.code !== 0) {
      throw new Error(`git commit failed: ${r.out}`);
    }
  };
  const resolve = async (sha: string) => {
    const r = await git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]);

    return r.code === 0 && r.out ? r.out : fail('unknown version');
  };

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
      const commits = (r.code === 0 && r.out ? r.out.split('\n') : []).map((line) => {
        const [sha, subject, authorName, at] = line.split('\x1f');

        return { sha, subject, authorName, at };
      });

      return { op: 'log', commits };
    }

    case 'show': {
      const sha = await resolve(request.sha);
      const r = await git(['-c', 'core.quotePath=false', 'show', '--name-status', '--format=', sha]);

      if (r.code !== 0) {
        throw new Error(`git show failed: ${r.out}`);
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
        const exclude = await exec(
          ['sh', '-c', 'mkdir -p .git/info && cat >> .git/info/exclude'],
          `\n${DEFAULT_EXCLUDES.join('\n')}\n`,
        );

        // Without the exclude list the first commit would take in node_modules for good.
        if (init.code !== 0 || exclude.code !== 0) {
          throw new Error(`git init failed: ${init.out} ${exclude.out}`.trim());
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
          throw new Error(`git read-tree failed: ${r.out}`);
        }

        await commit(`Kembali ke versi ${sha.slice(0, 7)}`, request.author);
      }

      return { op: 'restore', restored: !same, head: (await headOf())! };
    }
  }
}
