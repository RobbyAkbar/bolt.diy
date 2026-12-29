import {
  type GitRemote, type GitResult, GitStateError, type RemoteRequest, type Run, WORK_BRANCH, execUntil, failed, shaLine,
} from './git-ops.js';
import type { HelperSession, SandboxProvider } from './provider.js';

/** HTTP 409 `{ error, code, findings? }`. */
export class GitRemoteError extends Error {
  constructor(
    readonly code: 'auth' | 'unreachable' | 'rejected' | 'not-empty' | 'secrets' | 'no-base' | 'no-scanner',
    message: string,
    readonly findings?: { rule: string; file: string; commit: string }[],
  ) {
    super(message);
  }
}

/** Wall-clock budget of one runRemote call, all of its commands together. */
export const REMOTE_DEADLINE_MS = 300_000;

const WORKDIR = '/home/project';
const SANDBOX_GIT = ['git', '-c', 'core.hooksPath=/dev/null', '-c', `safe.directory=${WORKDIR}`];
export const HELPER_GIT = [
  'git', '-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', 'protocol.allow=never',
  '-c', 'protocol.file.allow=always', '-c', 'protocol.http.allow=always', '-c', 'protocol.https.allow=always',
  '-c', 'gc.auto=0', '-c', 'safe.directory=*',
];
export const HELPER_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: '/tmp', GIT_TERMINAL_PROMPT: '0' };
const UNREACHABLE = 'The Git host is not reachable from the sandbox network. Check RAKIT_EGRESS_ALLOW.';

/** The header, its value and its credential part (for Basic also the decoded pair and password) → '***'. */
export function scrub(text: string, remote: GitRemote): string {
  const value = remote.authHeader.slice('Authorization: '.length);
  const credential = value.slice(value.indexOf(' ') + 1).trim();
  const secrets = [remote.authHeader, value, credential];

  if (/^basic /i.test(value)) {
    const pair = Buffer.from(credential, 'base64').toString('utf8');
    secrets.push(pair, pair.slice(pair.indexOf(':') + 1));
  }

  return secrets
    .filter((s) => s.length >= 4)
    .sort((a, b) => b.length - a.length)
    .reduce((out, s) => out.replaceAll(s, '***'), text);
}

/** The environment of a `[T]` exec: the header for the remote's own host only, and no redirect to carry it elsewhere. */
export function tokenEnv(remote: GitRemote): Record<string, string> {
  const origin = new URL(remote.url);

  return {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `http.${origin.protocol}//${origin.host}/.extraHeader`,
    GIT_CONFIG_VALUE_0: remote.authHeader,
    GIT_CONFIG_KEY_1: 'http.followRedirects',
    GIT_CONFIG_VALUE_1: 'false',
  };
}

/** A failed token-carrying command, classified by its scrubbed output; `auth` first, git says `unable to access` for both. */
export function remoteFailure(what: string, r: Run, remote: GitRemote) {
  const out = scrub(r.out, remote);

  // GitLab answers 404 (`repository '…' not found`) to a token without access to the project.
  if (/Authentication failed|HTTP 401|HTTP 403|returned error: 40[13]|could not read Username|repository '.*' not found/.test(out)) {
    return new GitRemoteError('auth', 'The Git server rejected the token. Check the Git token.');
  }

  if (/Could not resolve host|Failed to connect|Connection timed out|SSL certificate problem|unable to access/.test(out)) {
    return new GitRemoteError('unreachable', UNREACHABLE);
  }

  if (/! \[rejected\]|\[remote rejected\]|non-fast-forward|protected branch/.test(out)) {
    return new GitRemoteError('rejected', 'The Git server rejected the push: the branch changed on the server or is protected.');
  }

  if (/couldn't find remote ref|not found in upstream/.test(out)) {
    return new GitRemoteError('no-base', 'The base branch does not exist on the Git server');
  }

  return failed(what, { code: r.code, out });
}

/**
 * Clone, fetch or push with the token, in a helper container that works in its own relay repository: the git
 * process holding the token never opens the sandbox's `.git`, which the sandbox (untrusted) controls.
 */
export async function runRemote(
  provider: Pick<SandboxProvider, 'exec' | 'helper'>,
  id: string,
  request: RemoteRequest,
  { deadlineMs = REMOTE_DEADLINE_MS, projectDir = WORKDIR, relayDir = '/tmp/relay' } = {},
): Promise<GitResult> {
  const helper = await provider.helper(id);

  try {
    return await steps(provider, id, helper, request, Date.now() + deadlineMs, projectDir, relayDir);
  } catch (error) {
    if (error instanceof GitRemoteError || error instanceof GitStateError) {
      throw error;
    }

    // A fresh error: nothing but the scrubbed message leaves, whatever else the original carried.
    throw new Error(scrub(error instanceof Error ? error.message : String(error), request.remote));
  } finally {
    await helper.remove();
  }
}

async function steps(
  provider: Pick<SandboxProvider, 'exec'>,
  id: string,
  helper: HelperSession,
  request: RemoteRequest,
  deadline: number,
  project: string,
  scratch: string,
): Promise<GitResult> {
  const { remote, base } = request;
  const relay = `${scratch}/repo`;

  const sandbox = (argv: string[]) => execUntil((a, o) => provider.exec(id, a, o), deadline, argv, undefined, { cwd: project });
  const sgit = (args: string[]) => sandbox([...SANDBOX_GIT, ...args]);
  // cwd `/`: never the project directory, so no helper git discovers the sandbox's repository.
  const h = (argv: string[], env = {}) =>
    execUntil((a, o) => helper.exec(a, o), deadline, argv, undefined, { cwd: '/', env: { ...HELPER_ENV, ...env } });
  const hgit = (args: string[]) => h([...HELPER_GIT, ...args]);
  const ok = async (what: string, run: Promise<Run>) => {
    const r = await run;

    if (r.code !== 0) {
      throw failed(what, { code: r.code, out: scrub(r.out, remote) });
    }

    return r;
  };
  const sha = async (what: string, run: Promise<Run>) => {
    const line = shaLine(await ok(what, run));

    if (!line) {
      throw new Error(`git ${what} gave no sha`);
    }

    return line;
  };
  /** `[T]`: the only execs whose environment carries the header. */
  const withToken = async (what: string, args: string[]) => {
    const r = await h([...HELPER_GIT, ...args], tokenEnv(remote));

    if (r.code !== 0) {
      throw remoteFailure(what, r, remote);
    }
  };

  switch (request.op) {
    case 'clone': {
      const occupied = async () =>
        (await ok('ls', sandbox(['ls', '-A', project]))).out.split('\n').some((name) => name && name !== '.rakit');
      const notEmpty = () =>
        new GitRemoteError('not-empty', 'The project folder already contains files, so the repository cannot be fetched into it.');

      // Without `replace` this is answered before anything touches the network.
      if (!request.replace && (await occupied())) {
        throw notEmpty();
      }

      const clone = `${scratch}/clone`;
      await withToken('clone', [
        'clone', '--no-checkout', '--no-tags', '--depth', '50', '--single-branch', '--branch', base, remote.url, clone,
      ]);
      await ok('checkout', hgit(['-C', clone, 'checkout', base]));

      if (request.replace) {
        // Only now that the code is here: a refused token or an unreachable host has deleted nothing. By the
        // helper: its tools are the image's own, and it holds no token in this exec.
        await ok('rm', h(['find', project, '-mindepth', '1', '-maxdepth', '1', '!', '-name', '.rakit', '-exec', 'rm', '-rf', '--', '{}', '+']));

        if (await occupied()) {
          throw notEmpty();
        }
      }

      // The files first and `.git` last, by a rename: a copy cut short leaves a folder that is not a repository
      // (not-empty, which `replace` clears), never a repository whose missing files read as deletions.
      // A plain copy: .git/config holds `remote.origin.url = <url>` and no credentials.
      const incoming = `${project}/.git.rakit-incoming`;
      await ok('mv', h(['mv', `${clone}/.git`, `${scratch}/dotgit`]));
      await ok('copy', h(['cp', '-a', `${clone}/.`, `${project}/`]));
      await ok('copy', h(['cp', '-a', `${scratch}/dotgit`, incoming]));
      // -T: a `.git` planted meanwhile makes this fail, not swallow the repository as a subfolder.
      await ok('mv', h(['mv', '-T', incoming, `${project}/.git`]));

      return { op: 'clone', head: await sha('rev-parse', sgit(['rev-parse', 'HEAD'])) };
    }

    case 'fetch': {
      const ref = `refs/remotes/origin/${base}`;
      const found = await sgit(['rev-parse', '-q', '--verify', ref]);
      const old = found.code === 0 ? await sha('rev-parse', Promise.resolve(found)) : null;

      await ok('init', hgit(['init', '--bare', relay]));

      if (old) {
        await ok('fetch', hgit([
          '-C', relay, 'fetch', '--no-tags', '--update-shallow', `file://${project}/.git`,
          '+refs/remotes/origin/*:refs/remotes/origin/*',
        ]));
      }

      await withToken('fetch', ['-C', relay, 'fetch', '--no-tags', remote.url, `+refs/heads/${base}:${ref}`]);

      const next = await sha('rev-parse', hgit(['-C', relay, 'rev-parse', '--verify', ref]));

      if (next === old) {
        return { op: 'fetch', updated: false, baseHead: next };
      }

      const bundle = '.git/rakit-fetch.bundle';
      // A bundle create killed by the deadline leaves its lock behind, which would block every later fetch.
      await ok('rm', sandbox(['rm', '-f', bundle, `${bundle}.lock`]));
      await ok('bundle', hgit(['-C', relay, 'bundle', 'create', `${project}/${bundle}`, ref, ...(old ? [`^${old}`] : [])]));

      try {
        await ok('fetch', sgit(['fetch', bundle, `+${ref}:${ref}`]));
      } finally {
        await sandbox(['rm', '-f', bundle]).catch(() => undefined);
      }

      return { op: 'fetch', updated: true, baseHead: next };
    }

    case 'push': {
      // Also checked by parseGitRequest; repeated here so no caller can push to the base or a foreign branch.
      if (!WORK_BRANCH.test(request.branch) || request.branch === base) {
        throw new Error('branch is invalid');
      }

      if ((await sgit(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0) {
        throw new GitStateError('merging', 'The merge is not finished');
      }

      // A planted fsmonitor would print into the output and read as a dirty tree.
      if ((await ok('status', sgit(['-c', 'core.fsmonitor=false', 'status', '--porcelain']))).out !== '') {
        throw new GitStateError('dirty', 'There are unsaved changes');
      }

      const head = await sha('rev-parse', sgit(['rev-parse', 'HEAD']));

      await ok('init', hgit(['init', '--bare', relay]));
      await ok('fetch', hgit(['-C', relay, 'fetch', '--no-tags', '--update-shallow', `file://${project}/.git`, 'HEAD']));

      if ((await sha('rev-parse', hgit(['-C', relay, 'rev-parse', 'FETCH_HEAD']))) !== head) {
        throw new Error('The project changed while it was being pushed; try again');
      }

      // The remote's own base, not the sandbox's claim about it.
      await withToken('fetch', ['-C', relay, 'fetch', '--no-tags', remote.url, `+refs/heads/${base}:refs/truth/base`]);

      // Nothing here that the base lacks: a merge request from it would be empty.
      if ((await ok('rev-list', hgit(['-C', relay, 'rev-list', '--count', `refs/truth/base..${head}`]))).out.trim() === '0') {
        throw new GitStateError('nothing', 'There are no changes beyond the base branch, so nothing was sent');
      }

      const report = `${scratch}/leaks.json`;
      const scan = await h([
        'gitleaks', 'git', '--no-banner', '--redact', '--ignore-gitleaks-allow', '--exit-code', '3', '--report-format', 'json',
        '--report-path', report, `--log-opts=refs/truth/base..${head}`, relay,
      ]);

      if (scan.code === 3) {
        const leaks = JSON.parse((await ok('cat', h(['cat', report]))).out) as { RuleID: string; File: string; Commit: string }[];

        throw new GitRemoteError(
          'secrets',
          'The changes contain secrets (tokens, keys, passwords), so they were not sent to the Git server.',
          leaks.slice(0, 20).map((l) => ({
            rule: String(l.RuleID),
            file: scrub(String(l.File), remote),
            commit: String(l.Commit).slice(0, 7),
          })),
        );
      }

      // 127: the image was built before gitleaks was added to services/runtime/image/Dockerfile.
      if (scan.code === 127) {
        throw new GitRemoteError(
          'no-scanner',
          'The secret scanner (gitleaks) is missing from the sandbox image, so nothing was sent. An admin needs to rebuild the sandbox image.',
        );
      }

      if (scan.code !== 0) {
        throw failed('secret scan', { code: scan.code, out: scrub(scan.out, remote) });
      }

      await withToken('push', ['-C', relay, 'push', remote.url, `${head}:refs/heads/${request.branch}`]);

      return { op: 'push', head };
    }
  }
}
