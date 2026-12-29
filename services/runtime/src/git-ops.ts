import type { ExecOptions, ExecSession, SandboxProvider } from './provider.js';

export type GitAuthor = { name: string; email: string };
export type GitRemote = { url: string; authHeader: string };
export type GitRequest =
  | { op: 'status' }
  | { op: 'changes' }
  | { op: 'log'; limit?: number }
  | { op: 'show'; sha: string }
  | { op: 'commit'; message: string; author: GitAuthor }
  | { op: 'restore'; sha: string; author: GitAuthor }
  | { op: 'branch'; name: string; base: string }
  | { op: 'merge'; base: string; author: GitAuthor; onConflict: 'abort' | 'keep' }
  | { op: 'merge-continue'; author: GitAuthor }
  | { op: 'merge-abort' }
  /** `replace`: empty the project folder (all but `.rakit`) first. */
  | { op: 'clone'; remote: GitRemote; base: string; replace?: true }
  | { op: 'fetch'; remote: GitRemote; base: string }
  | { op: 'push'; remote: GitRemote; base: string; branch: string };
export type RemoteRequest = Extract<GitRequest, { op: 'clone' | 'fetch' | 'push' }>;
export type GitCommit = { sha: string; subject: string; authorName: string; at: string };
export type GitResult =
  | {
      op: 'status';
      initialized: boolean;
      head: string | null;
      dirty: boolean;
      branch: string | null;
      merging: boolean;
      conflicts: string[];
    }
  | { op: 'log'; commits: GitCommit[] }
  | { op: 'show'; files: { path: string; status: string }[]; truncated: boolean }
  | { op: 'changes'; files: { status: string; path: string }[]; truncated: boolean; stat: string; patch: string }
  | { op: 'commit'; committed: boolean; head: string | null }
  | { op: 'restore'; restored: boolean; head: string }
  | { op: 'branch'; branch: string; head: string }
  | { op: 'merge'; merged: boolean; conflicts: string[]; head: string }
  | { op: 'merge-continue'; head: string }
  | { op: 'merge-abort'; head: string }
  | { op: 'clone'; head: string }
  | { op: 'fetch'; updated: boolean; baseHead: string }
  | { op: 'push'; head: string };

/** An invalid request or an unknown sha: the caller's fault (HTTP 400). */
export class GitRequestError extends Error {}

/** The repository is not in a state for this operation (HTTP 409 `{ error, code }`). */
export class GitStateError extends Error {
  constructor(
    readonly code: 'merging' | 'busy' | 'dirty' | 'no-base' | 'unresolved' | 'not-empty' | 'nothing',
    message: string,
  ) {
    super(message);
  }
}

export const WORK_BRANCH = /^rakit\/[a-z0-9][a-z0-9-]{0,62}\/[1-9][0-9]{0,5}$/;

/** 1–100 chars of [A-Za-z0-9._/-]; no leading '-' or '/', no '..', no '//', no trailing '/' or '.lock'. */
export function isBaseBranch(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    /^[A-Za-z0-9._/-]{1,100}$/.test(name) &&
    !/^[-/]|\.\.|\/\/|\/$|\.lock$/.test(name)
  );
}

const locks = new Map<string, Promise<void>>();

/** Runs `fn` after every earlier call for the same sandbox id has settled; waiting longer than `waitMs` (default 60 000) → GitStateError 'busy'. */
export async function gitLock<T>(id: string, fn: () => Promise<T>, waitMs = 60_000): Promise<T> {
  const prev = locks.get(id) ?? Promise.resolve();
  let release!: () => void;
  const tail = prev.then(() => new Promise<void>((r) => (release = r)));

  locks.set(id, tail);
  void tail.then(() => locks.get(id) === tail && locks.delete(id));

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((r) => (timer = setTimeout(() => r(false), waitMs)));
  const turn = await Promise.race([prev.then(() => true), timedOut]);

  clearTimeout(timer);

  if (!turn) {
    // The slot still waits for `prev`, then frees itself at once.
    void prev.then(() => release?.());
    throw new GitStateError('busy', 'Git sedang dipakai proses lain');
  }

  try {
    return await fn();
  } finally {
    release();
  }
}

const WORKDIR = '/home/project';
const MAX_OUTPUT = 1024 * 1024;
const MAX_FILES = 500;
const MAX_PATCH = 65_536;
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
const SECRET_EXCLUDES = ['# rakit secrets', '.env', '.env.*', '!.env.example'];
// The same names as pathspecs (a file, or everything under a directory, at any depth): tracked files are not ignored.
const SECRET_PATHSPECS = SECRET_EXCLUDES.filter((p) => !/^[#!]/.test(p)).flatMap((p) =>
  [`**/${p}`, `**/${p}/**`].map((glob) => `:(exclude,glob)${glob}`),
);
// Relative to the project folder, where every git command runs.
const SCRATCH_INDEX = '.git/rakit-changes-index';
const DROP_SCRATCH = `rm -f ${SCRATCH_INDEX} ${SCRATCH_INDEX}.lock`;
// Appends a list once, keyed by its first line; a repository made before the marker existed gets it on its next commit.
const ensureExcludes = (marker: string) =>
  `mkdir -p .git/info && { grep -qxF '${marker}' .git/info/exclude 2>/dev/null || cat >> .git/info/exclude; }`;
const SHA = /^[0-9a-f]{7,40}$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/g;

const fail = (message: string): never => {
  throw new GitRequestError(message);
};

export type Run = { code: number; out: string };

/** A short, single-line error: git output can be long and is logged, so only its first line goes in. */
export const failed = (what: string, r: Run) =>
  new Error(`git ${what} failed (exit ${r.code}): ${r.out.split('\n')[0].replace(CONTROL, '').slice(0, 200)}`);

/** rev-parse output with stderr merged in: the sha is the last line, and only a full sha counts. */
export const shaLine = (r: Run) => {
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

export const remoteOf = (value: any): GitRemote => {
  const url = value?.url;
  const header = value?.authHeader;

  // Whitespace and control characters are checked on the raw string: URL parsing would percent-encode them.
  // eslint-disable-next-line no-control-regex
  if (typeof url !== 'string' || url.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(url) || !/^https?:\/\//.test(url)) {
    fail('remote url is invalid');
  }

  let parsed: URL | undefined;

  try {
    parsed = new URL(url);
  } catch {
    fail('remote url is invalid');
  }

  if (parsed!.username || parsed!.password) {
    fail('remote url must not carry credentials');
  }

  if (typeof header !== 'string' || !/^Authorization: [\x21-\x7e][\x20-\x7e]{0,4000}$/.test(header)) {
    fail('remote authHeader is invalid');
  }

  return { url, authHeader: header };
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

/** `--name-status` lines; a rename's last column is its new path. */
const nameStatus = (out: string) => {
  const files = out
    .split('\n')
    // stderr is merged into the output: only `<status>\t<path>` lines are files.
    .filter((line) => /^[A-Z]+[0-9]*\t/.test(line))
    .map((line) => {
      const parts = line.split('\t');

      return { status: parts[0], path: parts.at(-1)! };
    });

  return { files: files.slice(0, MAX_FILES), truncated: files.length > MAX_FILES };
};

const TOO_BIG = `git output is larger than ${MAX_OUTPUT} bytes`;

/** Runs one command; a non-zero exit is a result, output beyond 1 MiB or the deadline is an error. */
export async function execUntil(
  open: (argv: string[], opts: ExecOptions) => Promise<ExecSession>,
  deadline: number,
  argv: string[],
  stdin?: string,
  opts: ExecOptions = {},
): Promise<Run> {
  if (Date.now() >= deadline) {
    throw new Error('git timed out');
  }

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<'timeout'>((r) => (timer = setTimeout(() => r('timeout'), deadline - Date.now())));
  const opened = await Promise.race([
    open(argv, { ...opts, stdin: stdin !== undefined }),
    timedOut,
  ]).catch((error) => {
    clearTimeout(timer);
    throw error;
  });

  if (opened === 'timeout') {
    throw new Error('git timed out');
  }

  const session = opened;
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
      overflow(new Error(TOO_BIG));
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
    throw new Error(TOO_BIG);
  }

  return { code, out: Buffer.concat(chunks).toString('utf8').trim() };
}

export function parseGitRequest(body: unknown): GitRequest {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  switch (b.op) {
    case 'status':
      return { op: 'status' };
    case 'changes':
      return { op: 'changes' };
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
    case 'branch': {
      if (typeof b.name !== 'string' || !WORK_BRANCH.test(b.name)) {
        fail('name is invalid');
      }

      if (!isBaseBranch(b.base) || b.base === b.name) {
        fail('base is invalid');
      }

      return { op: 'branch', name: b.name as string, base: b.base as string };
    }
    case 'merge': {
      if (!isBaseBranch(b.base)) {
        fail('base is invalid');
      }

      if (b.onConflict !== 'abort' && b.onConflict !== 'keep') {
        fail('onConflict is invalid');
      }

      return { op: 'merge', base: b.base as string, author: author(b.author), onConflict: b.onConflict as 'abort' | 'keep' };
    }
    case 'merge-continue':
      return { op: 'merge-continue', author: author(b.author) };
    case 'merge-abort':
      return { op: 'merge-abort' };
    case 'clone':
    case 'fetch':
    case 'push': {
      const remote = remoteOf(b.remote);

      if (!isBaseBranch(b.base)) {
        fail('base is invalid');
      }

      if (b.op === 'fetch') {
        return { op: 'fetch', remote, base: b.base as string };
      }

      if (b.op === 'clone') {
        if (b.replace !== undefined && typeof b.replace !== 'boolean') {
          fail('replace must be a boolean');
        }

        return { op: 'clone', remote, base: b.base as string, ...(b.replace === true ? { replace: true as const } : {}) };
      }

      if (typeof b.branch !== 'string' || !WORK_BRANCH.test(b.branch) || b.branch === b.base) {
        fail('branch is invalid');
      }

      return { op: 'push', remote, base: b.base as string, branch: b.branch as string };
    }
    default:
      return fail('unknown op');
  }
}

export async function runGit(
  provider: Pick<SandboxProvider, 'exec'>,
  id: string,
  request: Exclude<GitRequest, RemoteRequest>,
  { deadlineMs = GIT_DEADLINE_MS } = {},
): Promise<GitResult> {
  const deadline = Date.now() + deadlineMs;

  const exec = (argv: string[], stdin?: string, env?: Record<string, string>) =>
    execUntil((a, o) => provider.exec(id, a, o), deadline, argv, stdin, { cwd: WORKDIR, ...(env ? { env } : {}) });

  const git = async (args: string[], env?: Record<string, string>) => {
    const r = await exec([...GIT, ...args], undefined, env);

    // A process inside the sandbox is using git.
    if (r.code !== 0 && r.out.includes('index.lock')) {
      throw new GitStateError('busy', 'Git sedang dipakai proses lain');
    }

    return r;
  };
  const merging = async () => (await git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
  const refuseMerging = async () => {
    if (await merging()) {
      throw new GitStateError('merging', 'Penggabungan belum selesai');
    }
  };
  const unmerged = async () =>
    (await git(['-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U'])).out
      .split('\n')
      .filter(Boolean)
      .slice(0, 200);
  const needHead = async () => (await headOf()) ?? fail('git left no valid head');
  const baseRef = async (base: string) => {
    const ref = `refs/remotes/origin/${base}`;

    if ((await git(['rev-parse', '-q', '--verify', ref])).code !== 0) {
      throw new GitStateError('no-base', 'Branch induk belum diambil dari server');
    }

    return ref;
  };
  const refuseDirty = async (...extra: string[]) => {
    if ((await git(['status', '--porcelain', ...extra])).out !== '') {
      throw new GitStateError('dirty', 'Ada perubahan yang belum disimpan');
    }
  };
  const initialized = async () => (await git(['rev-parse', '--git-dir'])).code === 0;
  const headOf = async () => shaLine(await git(['rev-parse', '--verify', '--quiet', 'HEAD']));
  const staged = async (env?: Record<string, string>) => {
    // Without the exclude lists the commit would take in node_modules (or .env) for good.
    for (const list of [DEFAULT_EXCLUDES, SECRET_EXCLUDES]) {
      const exclude = await exec(['sh', '-c', ensureExcludes(list[0])], `\n${list.join('\n')}\n`);

      if (exclude.code !== 0) {
        throw failed('exclude', exclude);
      }
    }

    // The advice is forced on so a sandbox config cannot silence the embedded-repository warning.
    const add = await git(['-c', 'advice.addEmbeddedRepo=true', 'add', '-A'], env);
    const nested =
      add.code === 0
        ? /adding embedded git repository: (.+)/.exec(add.out)?.[1].replace(/\/+$/, '')
        : /'?([^'\n]+?)\/?'? does not have a commit checked out/.exec(add.out)?.[1];

    if (add.code !== 0 && nested === undefined) {
      throw failed('add', add);
    }

    if (nested !== undefined) {
      await git(['reset', '-q'], env);
      throw nestedRepo(nested);
    }

    const diff = await git(['diff', '--cached', '--quiet'], env);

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
        return { op: 'status', initialized: false, head: null, dirty: false, branch: null, merging: false, conflicts: [] };
      }

      const branch = await git(['symbolic-ref', '--short', '-q', 'HEAD']);

      return {
        op: 'status',
        initialized: true,
        head: await headOf(),
        dirty: (await git(['--no-optional-locks', 'status', '--porcelain'])).out !== '',
        branch: branch.code === 0 && branch.out ? branch.out : null,
        merging: await merging(),
        conflicts: await unmerged(),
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

      return { op: 'show', ...nameStatus(r.out) };
    }

    case 'changes': {
      const nothing = { op: 'changes' as const, files: [], truncated: false, stat: '', patch: '' };

      // Staging during a merge would mark its conflicts resolved.
      if (!(await initialized()) || (await merging())) {
        return nothing;
      }

      // Staged on a copy of the index: a summary must not change what later operations see. -p keeps git's racy check.
      const env = { GIT_INDEX_FILE: SCRATCH_INDEX };

      try {
        const copy = await exec([
          'sh', '-c', `${DROP_SCRATCH} && { [ ! -e .git/index ] || cp -p .git/index ${SCRATCH_INDEX}; }`,
        ]);

        if (copy.code !== 0) {
          throw failed('index copy', copy);
        }

        if (!(await staged(env))) {
          return nothing;
        }

        const diff = async (...args: string[]) => {
          const r = await git(['-c', 'core.quotePath=false', 'diff', '--cached', '--no-renames', ...args], env);

          if (r.code !== 0) {
            throw failed('diff', r);
          }

          return r.out;
        };
        const files = nameStatus(await diff('--name-status'));
        const stat = (await diff('--shortstat')).split('\n')[0];
        const unified = ['--no-color', '--no-ext-diff', '--no-textconv', '--unified=1'];
        const patch = await diff(...unified, '--', '.', ...SECRET_PATHSPECS).catch((error) => {
          // A patch too large to read is left out; the file list still describes the save point.
          if (error.message !== TOO_BIG) {
            throw error;
          }

          return '';
        });

        return { op: 'changes', ...files, stat, patch: patch.slice(0, MAX_PATCH) };
      } finally {
        // Best effort: it must not hide the real error, and the next call overwrites a leftover.
        await exec(['sh', '-c', DROP_SCRATCH]).catch(() => undefined);
      }
    }

    case 'commit': {
      await refuseMerging();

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
      await refuseMerging();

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

    case 'branch': {
      if (!(await initialized())) {
        throw new GitStateError('no-base', 'Branch induk belum diambil dari server');
      }

      await refuseMerging();

      // Checkout keeps untracked files (and refuses to overwrite them), so they move onto the new branch.
      if ((await git(['rev-parse', '-q', '--verify', `refs/heads/${request.name}`])).code === 0) {
        await refuseDirty('--untracked-files=no');

        const r = await git(['checkout', request.name]);

        if (r.code !== 0) {
          throw failed('checkout', r);
        }
      } else {
        let start = await baseRef(request.base);

        /*
         * Tracked edits with no branch to hold them yet (made after the clone, before the first work branch): the
         * branch starts at the commit they were made on, which the base contains, so they stay as they are and
         * "update from base" brings the rest. Edits on any other commit are refused as before.
         */
        if ((await git(['status', '--porcelain', '--untracked-files=no'])).out !== '') {
          const head = await headOf();

          if (!head || (await git(['merge-base', '--is-ancestor', head, start])).code !== 0) {
            throw new GitStateError('dirty', 'Ada perubahan yang belum disimpan');
          }

          start = head;
        }

        const r = await git(['checkout', '-b', request.name, '--no-track', start], { LC_ALL: 'C' });

        // Untracked files the base has too: the folder held files of its own before the code came.
        if (r.code !== 0 && /would be overwritten by checkout/.test(r.out)) {
          throw new GitStateError('not-empty', 'Ada berkas di workspace yang akan tertimpa kode dari Git. Hapus atau pindahkan dulu.');
        }

        if (r.code !== 0) {
          throw failed('checkout', r);
        }
      }

      return { op: 'branch', branch: request.name, head: await needHead() };
    }

    case 'merge': {
      await refuseMerging();
      await refuseDirty();

      const ref = await baseRef(request.base);
      const r = await git([
        '-c', `user.name=${request.author.name}`, '-c', `user.email=${request.author.email}`,
        'merge', '--no-edit', '-m', `Gabung ${request.base} terbaru`, ref,
      ]);

      if (r.code === 0) {
        return { op: 'merge', merged: true, conflicts: [], head: await needHead() };
      }

      const conflicts = await unmerged();

      if (conflicts.length === 0) {
        throw failed('merge', r);
      }

      if (request.onConflict === 'abort') {
        const abort = await git(['merge', '--abort']);

        if (abort.code !== 0) {
          throw failed('merge --abort', abort);
        }
      }

      return { op: 'merge', merged: false, conflicts, head: await needHead() };
    }

    case 'merge-continue': {
      if (!(await merging())) {
        fail('Tidak ada penggabungan yang sedang berjalan');
      }

      // Before anything is staged, so a refused continue keeps the conflict list.
      const left = await unmerged();
      // -s and the output decide, not the exit code: a path removed to resolve a modify/delete conflict is unreadable.
      const marked = left.length
        ? (await exec(['grep', '-lsE', '^(<<<<<<<|>>>>>>>)( |$)', '--', ...left])).out.split('\n').filter(Boolean)
        : [];

      if (marked.length) {
        throw new GitStateError('unresolved', marked.slice(0, 5).join(', '));
      }

      await staged();

      const check = await git(['diff', '--cached', '--check'], { LC_ALL: 'C' });

      if (check.out.includes('leftover conflict marker')) {
        const paths = new Set(
          check.out.split('\n').filter((l) => l.includes('leftover conflict marker')).map((l) => l.split(':')[0]),
        );

        throw new GitStateError('unresolved', [...paths].slice(0, 5).join(', '));
      }

      const r = await git([
        '-c', `user.name=${request.author.name}`, '-c', `user.email=${request.author.email}`,
        'commit', '--no-edit',
      ]);

      if (r.code !== 0) {
        throw failed('commit', r);
      }

      return { op: 'merge-continue', head: await needHead() };
    }

    case 'merge-abort': {
      if (!(await merging())) {
        fail('Tidak ada penggabungan yang sedang berjalan');
      }

      const r = await git(['merge', '--abort']);

      if (r.code !== 0) {
        throw failed('merge --abort', r);
      }

      return { op: 'merge-abort', head: await needHead() };
    }
  }
}
