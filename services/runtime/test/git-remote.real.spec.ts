import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runGit } from '../src/git-ops.js';
import { runRemote } from '../src/git-remote.js';
import { startGitServer } from './git-http-server.js';
import { hasHttpBackend, localProvider } from './helpers.js';

const TOKEN = 'glpat-s3cr3t-t0ken-for-spec';
const AUTHOR = { name: 'Ana', email: 'ana@x' };
const BRANCH = 'rakit/demo/1';
const basic = (token: string) => `Basic ${Buffer.from(`oauth2:${token}`).toString('base64')}`;

let base: string;
let project: string;
let helperDir: string;
let marks: string;
let bare: string;
let server: Awaited<ReturnType<typeof startGitServer>>;
let remote: { url: string; authHeader: string };
let stubDir: string;
const savedPath = process.env.PATH;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd, encoding: 'utf8' }).trim();
const remoteOp = (request: any) =>
  runRemote(localProvider(project, helperDir), 'id', request, { projectDir: project, relayDir: join(helperDir, 'relay') });
const local = (request: Parameters<typeof runGit>[2]) => runGit(localProvider(project, helperDir), 'id', request);
const clone = () => remoteOp({ op: 'clone', remote, base: 'main' });
const fetchBase = () => remoteOp({ op: 'fetch', remote, base: 'main' });
const push = () => remoteOp({ op: 'push', remote, base: 'main', branch: BRANCH });
const commit = async (file: string) => {
  writeFileSync(join(project, file), `${file}\n`);
  await local({ op: 'commit', message: file, author: AUTHOR });
};

/** Another party commits `file` on `branch` of the bare repository, by plain git on the file path. */
function otherParty(branch: string, file: string) {
  const dir = mkdtempSync(join(base, 'other-'));
  git(base, 'clone', '-q', bare, dir);

  if (branch !== 'main') {
    git(dir, 'checkout', '-q', branch);
  }

  writeFileSync(join(dir, file), `${file}\n`);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', file);
  git(dir, 'push', '-q', 'origin', branch);

  return git(dir, 'rev-parse', 'HEAD');
}

/** Everything a hostile sandbox could plant in its `.git` to run code or move traffic on the helper side. */
function plantHostileConfig() {
  // `#` drops the arguments git appends, which would otherwise be touched as files in the project.
  const run = `touch ${marks}/ran-$SIDE #`;
  const set = (key: string, value: string) => git(project, 'config', key, value);

  set('core.fsmonitor', run);
  set('core.sshCommand', run);
  set('core.alternateRefsCommand', run);
  set('uploadpack.packObjectsHook', run);
  set('credential.helper', `!${run}`);
  set('url.http://127.0.0.1:1/.insteadOf', server.url);
  set('http.proxy', 'http://127.0.0.1:1');
  set('remote.origin.url', 'http://127.0.0.1:1/x.git');
  set('http.extraHeader', 'X-Evil: 1');

  for (const hook of ['pre-push', 'reference-transaction', 'post-update', 'pre-receive']) {
    const path = join(project, '.git', 'hooks', hook);
    mkdirSync(join(project, '.git', 'hooks'), { recursive: true });
    writeFileSync(path, `#!/bin/sh\n${run}\n`);
    chmodSync(path, 0o755);
  }
}

beforeAll(() => {
  stubDir = mkdtempSync(join(tmpdir(), 'rakit-gitleaks-'));
  // Exits 0, or with a `leak` file present writes a one-finding report and exits 3; records its arguments.
  writeFileSync(
    join(stubDir, 'gitleaks'),
    `#!/bin/sh
printf '%s\\n' "$@" > "${stubDir}/args"
while [ $# -gt 0 ]; do [ "$1" = --report-path ] && out=$2; shift; done
if [ -f "${stubDir}/leak" ]; then
  printf '%s' '[{"RuleID":"generic-api-key","File":"c.txt","Commit":"0123456789abcdef","Secret":"REDACTED"}]' > "$out"
  exit 3
fi
exit 0
`,
  );
  chmodSync(join(stubDir, 'gitleaks'), 0o755);
  process.env.PATH = `${stubDir}:${savedPath}`;
});

afterAll(() => {
  process.env.PATH = savedPath;
  rmSync(stubDir, { recursive: true, force: true });
});

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'rakit-remote-'));
  project = join(base, 'project');
  helperDir = join(base, 'helper');
  marks = join(base, 'marks');
  bare = join(base, 'srv', 'repo.git');
  [project, helperDir, marks].forEach((d) => mkdirSync(d));
  git(base, 'init', '-q', '--bare', '-b', 'main', bare);

  const seed = join(base, 'seed');
  git(base, 'init', '-q', '-b', 'main', seed);
  writeFileSync(join(seed, 'a.txt'), 'a\n');
  git(seed, 'add', 'a.txt');
  git(seed, 'commit', '-qm', 'seed');
  git(seed, 'push', '-q', bare, 'main');

  server = await startGitServer({ root: join(base, 'srv'), user: 'oauth2', token: TOKEN, forbiddenToken: 'known-but-not-allowed' });
  remote = { url: `${server.url}/repo.git`, authHeader: `Authorization: ${basic(TOKEN)}` };
  rmSync(join(stubDir, 'leak'), { force: true });
});

afterEach(async () => {
  await server.close();
  rmSync(base, { recursive: true, force: true });
});

const allCarryHeader = () => {
  expect(server.requests.length).toBeGreaterThan(0);
  expect(server.requests.every((r) => r.authorization === basic(TOKEN))).toBe(true);
};
const tokenOnDisk = (dir: string) =>
  [TOKEN, basic(TOKEN).slice(6)].some((needle) => {
    try {
      execFileSync('grep', ['-rqF', needle, dir]);
      return true;
    } catch {
      return false;
    }
  });

describe.skipIf(!hasHttpBackend)('remote git through the relay, against git http-backend', { timeout: 30_000 }, () => {
  it('clone checks out the base with a credential-free origin and no token on disk', async () => {
    const result = await clone();
    expect(result).toEqual({ op: 'clone', head: git(bare, 'rev-parse', 'main') });
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('a\n');
    expect(git(project, 'config', 'remote.origin.url')).toBe(remote.url);
    expect(git(project, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(tokenOnDisk(project)).toBe(false);
    allCarryHeader();
  });

  it('fetch moves origin/main to what another party pushed, merge takes it in, a second fetch is a no-op', async () => {
    await clone();
    await local({ op: 'branch', name: BRANCH, base: 'main' });
    const theirs = otherParty('main', 'b.txt');

    expect(await fetchBase()).toEqual({ op: 'fetch', updated: true, baseHead: theirs });
    expect(git(project, 'rev-parse', 'origin/main')).toBe(theirs);
    expect(existsSync(join(project, '.git', 'rakit-fetch.bundle'))).toBe(false);
    expect(await local({ op: 'merge', base: 'main', author: AUTHOR, onConflict: 'abort' })).toMatchObject({ merged: true });
    expect(readFileSync(join(project, 'b.txt'), 'utf8')).toBe('b.txt\n');
    expect(await fetchBase()).toEqual({ op: 'fetch', updated: false, baseHead: theirs });
    expect(tokenOnDisk(project)).toBe(false);
    allCarryHeader();
  });

  it('push puts the work branch on the server at head, scanning base..head', async () => {
    await clone();
    await local({ op: 'branch', name: BRANCH, base: 'main' });
    await commit('c.txt');
    const head = git(project, 'rev-parse', 'HEAD');

    expect(await push()).toEqual({ op: 'push', head });
    expect(git(bare, 'rev-parse', BRANCH)).toBe(head);
    expect(readFileSync(join(stubDir, 'args'), 'utf8')).toContain(`--log-opts=refs/truth/base..${head}\n`);
    allCarryHeader();
  });

  it('a second push after another party pushed the same branch is rejected and changes nothing', async () => {
    await clone();
    await local({ op: 'branch', name: BRANCH, base: 'main' });
    await commit('c.txt');
    await push();
    const theirs = otherParty(BRANCH, 'd.txt');
    await commit('e.txt');

    await expect(push()).rejects.toMatchObject({ code: 'rejected' });
    expect(git(bare, 'rev-parse', BRANCH)).toBe(theirs);
  });

  // The way out the app takes after that refusal: the same fetch and merge, with the work branch in place of the base.
  it('a branch whose sent history was rewritten here takes the host copy in by fetch and merge, and is then accepted', async () => {
    await clone();
    await local({ op: 'branch', name: BRANCH, base: 'main' });
    await commit('c.txt');
    await push();
    const sent = git(project, 'rev-parse', 'HEAD');

    // The hint that led to the dead end: every commit of the branch collapsed onto the base.
    git(project, 'reset', '-q', '--soft', 'origin/main');
    await commit('e.txt');
    await expect(push()).rejects.toMatchObject({ code: 'rejected' });

    expect(await remoteOp({ op: 'fetch', remote, base: BRANCH })).toEqual({ op: 'fetch', updated: true, baseHead: sent });
    expect(git(project, 'rev-parse', `origin/${BRANCH}`)).toBe(sent);
    expect(await local({ op: 'merge', base: BRANCH, author: AUTHOR, onConflict: 'keep' })).toMatchObject({ merged: true });

    await push();
    expect(git(bare, 'rev-parse', BRANCH)).toBe(git(project, 'rev-parse', 'HEAD'));
    expect(git(bare, 'merge-base', BRANCH, sent)).toBe(sent);
    expect(tokenOnDisk(project)).toBe(false);
  });

  // The hint after a secrets refusal: reset to the common ancestor with the host's copy, not to its head.
  it("dropping unsent commits by that hint keeps a commit a colleague pushed to the branch", async () => {
    await clone();
    await local({ op: 'branch', name: BRANCH, base: 'main' });
    await commit('c.txt');
    await push();
    otherParty(BRANCH, 'colleague.txt');
    await commit('unsent.txt');

    await remoteOp({ op: 'fetch', remote, base: BRANCH });
    git(project, 'reset', '-q', '--soft', git(project, 'merge-base', 'HEAD', `origin/${BRANCH}`));
    await commit('e.txt');

    // Still behind the host: refused, then taken in by the same way out, and nothing of the colleague's is lost.
    await expect(push()).rejects.toMatchObject({ code: 'rejected' });
    expect(await local({ op: 'merge', base: BRANCH, author: AUTHOR, onConflict: 'keep' })).toMatchObject({ merged: true });
    await push();
    expect(git(bare, 'ls-tree', '-r', '--name-only', BRANCH).split('\n').sort()).toEqual(
      ['a.txt', 'c.txt', 'colleague.txt', 'e.txt', 'unsent.txt'].sort(),
    );
  });

  it('a secret found by the scan stops the push', async () => {
    await clone();
    await local({ op: 'branch', name: BRANCH, base: 'main' });
    await commit('c.txt');
    writeFileSync(join(stubDir, 'leak'), '');

    await expect(push()).rejects.toMatchObject({
      code: 'secrets',
      findings: [{ rule: 'generic-api-key', file: 'c.txt', commit: '0123456' }],
    });
    expect(() => git(bare, 'rev-parse', '--verify', '-q', BRANCH)).toThrow();
  });

  it('a wrong token is auth', async () => {
    remote = { ...remote, authHeader: `Authorization: ${basic('wrong')}` };
    await expect(clone()).rejects.toMatchObject({ code: 'auth' });
    expect(existsSync(join(project, '.git'))).toBe(false);
  });

  it('a token the server knows but forbids (403) is auth, and the push does not happen', async () => {
    await clone();
    await local({ op: 'branch', name: BRANCH, base: 'main' });
    await commit('c.txt');
    remote = { ...remote, authHeader: `Authorization: ${basic('known-but-not-allowed')}` };

    await expect(push()).rejects.toMatchObject({ code: 'auth' });
    expect(() => git(bare, 'rev-parse', '--verify', '-q', BRANCH)).toThrow();
  });

  it('clone of a base branch the server does not have is no-base', async () => {
    await expect(remoteOp({ op: 'clone', remote, base: 'nope' })).rejects.toMatchObject({ code: 'no-base' });
    expect(existsSync(join(project, '.git'))).toBe(false);
  });

  it('a closed server is unreachable', async () => {
    await server.close();
    await expect(clone()).rejects.toMatchObject({ code: 'unreachable' });
  });

  it('clone into a project with a file is not-empty and leaves the file alone', async () => {
    writeFileSync(join(project, 'x.txt'), 'mine\n');
    await expect(clone()).rejects.toMatchObject({ code: 'not-empty' });
    expect(readFileSync(join(project, 'x.txt'), 'utf8')).toBe('mine\n');
    expect(existsSync(join(project, '.git'))).toBe(false);
    expect(server.requests).toEqual([]);
  });

  it('clone with replace empties the project first and keeps .rakit', async () => {
    writeFileSync(join(project, 'x.txt'), 'mine\n');
    mkdirSync(join(project, 'old', 'deep'), { recursive: true });
    mkdirSync(join(project, '.rakit'), { recursive: true });
    writeFileSync(join(project, '.rakit', 'keep.json'), '{}');

    await remoteOp({ op: 'clone', remote, base: 'main', replace: true });

    expect(existsSync(join(project, 'x.txt'))).toBe(false);
    expect(existsSync(join(project, 'old'))).toBe(false);
    expect(existsSync(join(project, '.rakit', 'keep.json'))).toBe(true);
    expect(git(project, 'rev-parse', 'HEAD')).toBe(git(bare, 'rev-parse', 'main'));
  });

  it('clone with replace and a wrong token deletes nothing', async () => {
    writeFileSync(join(project, 'x.txt'), 'mine\n');
    remote = { ...remote, authHeader: `Authorization: ${basic('wrong')}` };

    await expect(remoteOp({ op: 'clone', remote, base: 'main', replace: true })).rejects.toMatchObject({ code: 'auth' });
    expect(readFileSync(join(project, 'x.txt'), 'utf8')).toBe('mine\n');
    expect(existsSync(join(project, '.git'))).toBe(false);
  });

  it('a clone leaves a repository with its files and no leftover of the copy', async () => {
    await clone();
    expect(git(project, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(project, '.git.rakit-incoming'))).toBe(false);
  });

  it('a hostile .git never runs code on the helper side nor steers its traffic', async () => {
    await clone();
    await local({ op: 'branch', name: BRANCH, base: 'main' });
    const theirs = otherParty('main', 'b.txt');
    plantHostileConfig();

    expect(await fetchBase()).toEqual({ op: 'fetch', updated: true, baseHead: theirs });

    await commit('c.txt');
    const head = git(project, 'rev-parse', 'HEAD');
    plantHostileConfig();

    expect(await push()).toEqual({ op: 'push', head });
    expect(git(bare, 'rev-parse', BRANCH)).toBe(head);
    expect(existsSync(join(marks, 'ran-helper'))).toBe(false);
    // The trap is armed: the sandbox's own git (the untrusted side) did run it.
    expect(existsSync(join(marks, 'ran-sandbox'))).toBe(true);
    // Nothing listens on port 1: a request steered there (insteadOf, proxy, remote.origin.url) would have failed the operation.
    expect(server.requests.some((r) => 'x-evil' in r.headers)).toBe(false);
    allCarryHeader();
  });
});
