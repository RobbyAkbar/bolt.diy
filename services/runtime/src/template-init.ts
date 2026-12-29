import {
  GIT_DEADLINE_MS, type GitAuthor, type GitRemote, type GitRequest, GitRequestError, GitStateError, type Run, execUntil,
  failed, parseGitRequest, remoteOf, runGit, shaLine,
} from './git-ops.js';
import { GitRemoteError, HELPER_ENV, HELPER_GIT, REMOTE_DEADLINE_MS, remoteFailure, scrub, tokenEnv } from './git-remote.js';
import type { ExecOptions, ExecSession, SandboxProvider } from './provider.js';

export type TemplateStep = 'check' | 'fetch' | 'generate' | 'setup' | 'commit';
export type TemplateFailCode =
  | 'not-empty' | 'has-repo' | 'missing-toolchain' | 'auth' | 'unreachable' | 'no-sha' | 'no-subdir' | 'empty'
  | 'generator-failed' | 'setup-failed' | 'timeout' | 'failed';

export class TemplateInitError extends Error {
  constructor(readonly code: TemplateFailCode, message: string, readonly detail?: string) {
    super(message);
  }
}

export type TemplateInitRequest = {
  slug: string;
  /** 40 hex, or `builtin-<n>` for a generator RakIT ships. */
  sha: string;
  author: GitAuthor;
  /** Exactly one of source / generator is non-null. */
  source: { remote: GitRemote; subdir: string } | null;
  generator: string[] | null;
  variableFiles: string[];
  values: Record<string, string>;
  setup: string[];
  requires: string[];
  replace?: true;
};

/** Wall-clock budget of one runTemplateInit call, all of its commands together. */
export const TEMPLATE_DEADLINE_MS = 900_000;

const WORKDIR = '/home/project';
const FULL_SHA = /^[0-9a-f]{40}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;
// As the admin API checks it: no `.` or `..` segment, no space, no character that `find -path` reads as a pattern.
const SUBDIR = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*){0,7}$/;
/** Manifest word → the binary that proves it. */
const TOOLCHAINS = new Map([
  ['node', 'node'], ['python', 'python3'], ['dotnet', 'dotnet'], ['java', 'java'], ['go', 'go'], ['php', 'php'],
]);
const PROBE = `for w in ${[...TOOLCHAINS.values()].join(' ')}; do if command -v "$w" >/dev/null 2>&1; then echo "$w"; fi; done`;
const MAX_KEPT = 65_536;
const MAX_TAIL = 2_000;
const KILL_WAIT_MS = 5_000;
// Build daemons outlive their command and would keep the exec's output stream open, so it would never seem to end.
const NO_BUILD_DAEMONS = { MSBUILDDISABLENODEREUSE: '1', DOTNET_CLI_USE_MSBUILD_SERVER: '0' };

/*
 * Reads `{ files, values }` from stdin. The files come from the template, so each must be its own real path inside the
 * project: that rules out a symlink anywhere on the way. A NUL marks a binary file, which a changed length would
 * corrupt; latin1 keeps every byte of a text that is not a placeholder.
 */
const FILL_VARIABLES = `
const fs = require('node:fs'), path = require('node:path');
let input = '';
process.stdin.setEncoding('utf8').on('data', (d) => (input += d)).on('end', () => {
  const { files, values } = JSON.parse(input);
  const root = fs.realpathSync(process.cwd());
  for (const file of files) {
    const full = path.resolve(root, file);
    if (!full.startsWith(root + path.sep)) continue;
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.size > 1048576 || fs.realpathSync(full) !== full) continue;
    const old = fs.readFileSync(full, 'latin1');
    if (old.includes('\\0')) continue;
    const next = old.replace(/\\{\\{([A-Z][A-Z0-9_]*)\\}\\}/g, (all, key) =>
      Object.hasOwn(values, key) ? Buffer.from(values[key]).toString('latin1') : all);
    if (next !== old) fs.writeFileSync(full, next, 'latin1');
  }
});`;

const commitMessage = (slug: string, sha: string) => `Dari template ${slug}@${sha}`;

/** Throws GitRequestError (HTTP 400). */
export function parseTemplateInit(body: unknown): TemplateInitRequest {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, any>;
  const check = (valid: boolean, what: string) => {
    if (!valid) {
      throw new GitRequestError(`${what} is invalid`);
    }
  };
  const lines = (value: unknown, count: number, chars: number): value is string[] =>
    Array.isArray(value) &&
    value.length <= count &&
    value.every((v) => typeof v === 'string' && v.length >= 1 && v.length <= chars && !/\p{Cc}/u.test(v));

  const { slug, sha, variableFiles, values, setup, requires, replace } = b;
  const source = b.source ?? null;
  const generator = b.generator ?? null;

  check(typeof slug === 'string' && SLUG.test(slug), 'slug');
  check((source === null) !== (generator === null), 'source or generator');
  // A source is fetched by its sha, so there it must be a real one.
  check(typeof sha === 'string' && (FULL_SHA.test(sha) || (!source && /^builtin-[0-9]{1,4}$/.test(sha))), 'sha');
  check(source === null || source.subdir === '' || (typeof source.subdir === 'string' && source.subdir.length <= 300 && SUBDIR.test(source.subdir)), 'subdir');
  check(generator === null || (lines(generator, 64, 500) && generator.length > 0), 'generator');
  check(lines(variableFiles, 200, 300) && variableFiles.every((f) => !f.startsWith('/') && !f.split('/').includes('..')), 'variableFiles');
  check(
    values !== null && typeof values === 'object' && !Array.isArray(values) && Object.keys(values).length <= 20 &&
      Object.entries(values).every(([k, v]) => /^[A-Z][A-Z0-9_]{0,31}$/.test(k) && typeof v === 'string' && v.length <= 200),
    'values',
  );
  check(lines(setup, 10, 500), 'setup');
  check(lines(requires, TOOLCHAINS.size, 10) && requires.every((w) => TOOLCHAINS.has(w)), 'requires');
  check(replace === undefined || typeof replace === 'boolean', 'replace');

  const { author } = parseGitRequest({ op: 'commit', message: commitMessage(slug, sha), author: b.author }) as Extract<
    GitRequest,
    { op: 'commit' }
  >;

  return {
    slug, sha, author, source: source && { remote: remoteOf(source.remote), subdir: source.subdir }, generator,
    variableFiles, values, setup, requires, ...(replace ? { replace: true as const } : {}),
  };
}

const timedOut = (detail?: string) => new TemplateInitError('timeout', 'Penyiapan template melewati batas waktu.', detail);
const notEmpty = () =>
  new TemplateInitError('not-empty', 'Workspace sudah berisi berkas, jadi template tidak bisa dipasang ke dalamnya.');

/** Like execUntil for a command of the template's own, which may print without end: only the end of its output is kept. */
async function runStep(
  open: (argv: string[], opts: ExecOptions) => Promise<ExecSession>,
  deadline: number,
  argv: string[],
  opts: ExecOptions,
): Promise<{ code: number; tail: string }> {
  if (Date.now() >= deadline) {
    throw timedOut();
  }

  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<'timeout'>((r) => (timer = setTimeout(() => r('timeout'), deadline - Date.now())));

  try {
    const opening = open(argv, opts);
    const session = await Promise.race([opening, expired]);

    if (session === 'timeout') {
      void opening.then((late) => late.kill()).catch(() => undefined);
      throw timedOut();
    }

    let kept = Buffer.alloc(0);
    const tail = () => kept.toString('utf8').trim().slice(-MAX_TAIL);
    session.onData((chunk) => (kept = Buffer.concat([kept, chunk]).subarray(-MAX_KEPT)));

    const code = await Promise.race([session.exit, expired]);

    if (code === 'timeout') {
      // The folder is emptied next, so the command must be gone by then; one that cannot be killed is not waited for.
      const gone = session.kill().then(() => session.exit).catch(() => undefined);
      await Promise.race([gone, new Promise((r) => setTimeout(r, KILL_WAIT_MS).unref())]);
      throw timedOut(tail());
    }

    return { code, tail: tail() };
  } finally {
    clearTimeout(timer);
  }
}

/** Whatever went wrong as a TemplateInitError; nothing but scrubbed text leaves. */
function asInitError(error: unknown, remote: GitRemote | undefined) {
  if (error instanceof TemplateInitError) {
    return error;
  }

  const raw = error instanceof Error ? error.message : String(error);
  const message = remote ? scrub(raw, remote) : raw;

  // execUntil's own words, from this file's commands as well as from runGit's.
  if (message === 'git timed out') {
    return timedOut();
  }

  // These two are written for the user (a nested repository, git in use by another process).
  return error instanceof GitRequestError || error instanceof GitStateError
    ? new TemplateInitError('failed', message)
    : new TemplateInitError('failed', 'Penyiapan template gagal.', message);
}

/**
 * Puts a template into an empty project folder: one pinned commit, fetched by the helper container (the only place
 * that sees the token), or a generator run in the sandbox. Then variables, setup and the first commit.
 * The caller holds gitLock.
 */
export async function runTemplateInit(
  provider: Pick<SandboxProvider, 'exec' | 'helper'>,
  id: string,
  request: TemplateInitRequest,
  {
    deadlineMs = TEMPLATE_DEADLINE_MS, projectDir = WORKDIR, scratchDir = '/tmp/template', onStep = () => undefined,
  }: { deadlineMs?: number; projectDir?: string; scratchDir?: string; onStep?: (step: TemplateStep) => void } = {},
): Promise<{ head: string; setupFailed?: { command: string; tail: string } }> {
  const deadline = Date.now() + deadlineMs;
  const { source, generator } = request;
  const inSandbox = (argv: string[], opts: ExecOptions) => provider.exec(id, argv, opts);
  const sandbox = (argv: string[], stdin?: string, until = deadline) =>
    execUntil(inSandbox, until, argv, stdin, { cwd: projectDir });
  const step = (argv: string[]) => runStep(inSandbox, deadline, argv, { cwd: projectDir, env: NO_BUILD_DAEMONS });
  const ok = async (what: string, run: Promise<Run>) => {
    const r = await run;

    if (r.code !== 0) {
      throw failed(what, r);
    }

    return r;
  };
  const occupied = async () =>
    (await ok('find', sandbox([
      'find', projectDir, '-mindepth', '1', '!', '-path', `${projectDir}/.rakit`,
      '!', '-path', `${projectDir}/.rakit/requirements.json`, '-print', '-quit',
    ]))).out !== '';
  /** All but `.rakit/requirements.json`. On its own budget: it also cleans up after a passed deadline. */
  const empty = async () => {
    const until = Date.now() + GIT_DEADLINE_MS;
    const clear = (dir: string, keep: string) =>
      sandbox(['find', dir, '-mindepth', '1', '-maxdepth', '1', '!', '-name', keep, '-exec', 'rm', '-rf', '--', '{}', '+'], undefined, until);
    const top = await clear(projectDir, '.rakit');
    // Without a `.rakit` this one fails, which is fine.
    await clear(`${projectDir}/.rakit`, 'requirements.json');
    await ok('rm', Promise.resolve(top));
  };
  let ours = false;

  try {
    onStep('check');

    const present = (await ok('probe', sandbox(['sh', '-c', PROBE]))).out.split('\n');
    const missing = request.requires.filter((word) => !present.includes(TOOLCHAINS.get(word)!));

    if (missing.length) {
      throw new TemplateInitError(
        'missing-toolchain',
        `Template ini butuh toolchain yang tidak ada di image sandbox: ${missing.join(', ')}. Hubungi admin RakIT.`,
      );
    }

    const repo = await sandbox(['test', '-e', `${projectDir}/.git`]);

    if (repo.code === 0) {
      throw request.replace
        ? new TemplateInitError('has-repo', 'Workspace ini sudah punya riwayat versi, jadi tidak bisa dikosongkan untuk template.')
        : notEmpty();
    }

    // Only 1 means "no such file"; anything else is no answer, and what follows may delete.
    if (repo.code !== 1) {
      throw failed('test', repo);
    }

    if (!request.replace && (await occupied())) {
      throw notEmpty();
    }

    ours = true;

    if (request.replace) {
      await empty();

      if (await occupied()) {
        throw notEmpty();
      }
    }

    if (source) {
      onStep('fetch');
      await fetchSource(provider, id, source, request.sha, Math.min(deadline, Date.now() + REMOTE_DEADLINE_MS), projectDir, scratchDir);

      if (request.variableFiles.length) {
        await ok('variables', sandbox(
          ['node', '-e', FILL_VARIABLES],
          JSON.stringify({ files: request.variableFiles, values: request.values }),
        ));
      }
    }

    if (generator) {
      onStep('generate');

      const r = await step(generator);

      if (r.code !== 0) {
        throw new TemplateInitError('generator-failed', 'Generator template gagal.', r.tail);
      }

      // The check found none, so it is the generator's own; the project starts with RakIT's first commit.
      await ok('rm', sandbox(['rm', '-rf', '--', `${projectDir}/.git`]));
    }

    const setup = async () => {
      if (request.setup.length) {
        onStep('setup');
      }

      for (const command of request.setup) {
        const { code, tail } = await step(['bash', '-lc', command]).catch((error) => {
          // With a source the project is committed by now: kept for the user to repair, like after a non-zero exit.
          if (source && error instanceof TemplateInitError && error.code === 'timeout') {
            return { code: -1, tail: error.detail ?? '' };
          }

          throw error;
        });

        if (code !== 0) {
          return { command, tail };
        }
      }

      return undefined;
    };
    const commit = async () => {
      onStep('commit');

      const r = await runGit(
        provider,
        id,
        { op: 'commit', message: commitMessage(request.slug, request.sha), author: request.author },
        { deadlineMs: deadline - Date.now() },
      );

      if (r.op !== 'commit' || !r.committed) {
        throw new TemplateInitError('empty', 'Template tidak menghasilkan berkas apa pun.');
      }

      if (!r.head) {
        throw new Error('git commit left no valid head');
      }

      return r.head;
    };

    if (source) {
      const head = await commit();
      const setupFailed = await setup();

      return { head, ...(setupFailed ? { setupFailed } : {}) };
    }

    // Setup first: a restore writes the lock files that belong in the first commit.
    const broken = await setup();

    if (broken) {
      throw new TemplateInitError('setup-failed', `Penyiapan template gagal: ${broken.command}`, broken.tail);
    }

    return { head: await commit() };
  } catch (error) {
    if (ours) {
      await empty().catch(() => undefined);
    }

    throw asInitError(error, source?.remote);
  }
}

/** Fetches exactly `sha` in a helper container and copies its files (never its `.git`) into the project folder. */
async function fetchSource(
  provider: Pick<SandboxProvider, 'helper'>,
  id: string,
  { remote, subdir }: { remote: GitRemote; subdir: string },
  sha: string,
  deadline: number,
  project: string,
  scratch: string,
) {
  const helper = await provider.helper(id);

  try {
    const clone = `${scratch}/clone`;
    // cwd `/`: never the project directory, which the sandbox controls.
    const h = (argv: string[], env = {}) =>
      execUntil((a, o) => helper.exec(a, o), deadline, argv, undefined, { cwd: '/', env: { ...HELPER_ENV, ...env } });
    const ok = async (what: string, argv: string[]) => {
      const r = await h(argv);

      if (r.code !== 0) {
        throw failed(what, { code: r.code, out: scrub(r.out, remote) });
      }

      return r;
    };

    await ok('init', [...HELPER_GIT, 'init', clone]);

    // `[T]`: the only exec whose environment carries the header.
    const fetched = await h([...HELPER_GIT, '-C', clone, 'fetch', '--depth', '1', '--no-tags', remote.url, sha], tokenEnv(remote));

    if (fetched.code !== 0) {
      if (/not our ref|unadvertised object|no such remote ref/i.test(fetched.out)) {
        throw new TemplateInitError(
          'no-sha',
          'Host Git tidak mengizinkan pengambilan commit yang disinkronkan. Tekan Sinkronkan lagi di konsol admin.',
        );
      }

      const error = remoteFailure('fetch', fetched, remote);

      throw error instanceof GitRemoteError && (error.code === 'auth' || error.code === 'unreachable')
        ? new TemplateInitError(error.code, error.message)
        : error;
    }

    await ok('checkout', [...HELPER_GIT, '-C', clone, 'checkout', '--detach', 'FETCH_HEAD']);

    if (shaLine(await ok('rev-parse', [...HELPER_GIT, '-C', clone, 'rev-parse', 'HEAD'])) !== sha) {
      throw new Error('the server sent another commit than the pinned one');
    }

    await ok('rm', ['rm', '-rf', `${clone}/.git`]);

    // -z: execUntil trims, and a trimmed name could be another entry of the repository.
    const real = await h(['realpath', '-e', '-z', subdir ? `${clone}/${subdir}` : clone]);
    const dir = real.out.replace(/\0$/, '');
    const inside = dir === clone || (dir.startsWith(`${clone}/`) && SUBDIR.test(dir.slice(clone.length + 1)));

    if (real.code !== 0 || !inside || (await h(['test', '-d', dir])).code !== 0) {
      throw new TemplateInitError('no-subdir', `Subfolder template tidak ada di repositori: ${subdir}`);
    }

    // Before the copy, so nothing is removed through a symlink the template brings: the manifest, requirements (the
    // project's own must survive) and a `.rakit` that is no folder.
    const own = `${dir}/.rakit`;
    await ok('rm', [
      'find', dir, '-mindepth', '1', '-maxdepth', '2',
      '(', '-path', own, '!', '-type', 'd', '-o', '-path', `${own}/template.json`, '-o', '-path', `${own}/requirements.json`, ')',
      '-exec', 'rm', '-rf', '--', '{}', '+',
    ]);

    // A `.rakit` that held nothing else must not land as a bare folder.
    await ok('rm', ['find', dir, '-mindepth', '1', '-maxdepth', '1', '-path', own, '-type', 'd', '-empty', '-delete']);
    await ok('copy', ['cp', '-a', `${dir}/.`, `${project}/`]);
  } finally {
    await helper.remove();
  }
}
