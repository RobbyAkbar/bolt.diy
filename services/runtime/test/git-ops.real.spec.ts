import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitLock, runGit } from '../src/git-ops.js';
import { hasGit, localProvider } from './helpers.js';

const AUTHOR = { name: 'Ana', email: 'ana@x' };
let dir: string;

const sh = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const write = (name: string, text: string) => writeFileSync(join(dir, name), text);
const run = (request: Parameters<typeof runGit>[2]) => runGit(localProvider(dir), 'id', request);
const commit = (message: string) => run({ op: 'commit', message, author: AUTHOR });
const status = () => run({ op: 'status' }) as Promise<any>;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'rakit-git-'));
  write('a.txt', 'one\n');
  await commit('first');
  // What `git fetch` would leave behind: origin/main at the first commit.
  sh('update-ref', 'refs/remotes/origin/main', 'HEAD');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Leaves the work branch and origin/main with different edits of a.txt. */
async function diverge() {
  await run({ op: 'branch', name: 'rakit/demo/1', base: 'main' });
  write('a.txt', 'mine\n');
  await commit('mine');
  sh('checkout', '-q', '--detach', 'origin/main');
  write('a.txt', 'theirs\n');
  sh('-c', 'user.name=T', '-c', 'user.email=t@x', 'commit', '-qam', 'theirs');
  sh('update-ref', 'refs/remotes/origin/main', 'HEAD');
  sh('checkout', '-q', 'rakit/demo/1');
}

describe.skipIf(!hasGit)('git operations on a real repository', () => {
  it('branch creates from origin/main, then only switches', async () => {
    const created = (await run({ op: 'branch', name: 'rakit/demo/1', base: 'main' })) as any;
    expect(created.branch).toBe('rakit/demo/1');
    expect(created.head).toBe(sh('rev-parse', 'origin/main'));
    expect((await status()).branch).toBe('rakit/demo/1');

    sh('checkout', '-q', '--detach');
    expect(await run({ op: 'branch', name: 'rakit/demo/1', base: 'main' })).toEqual({
      op: 'branch',
      branch: 'rakit/demo/1',
      head: created.head,
    });
    expect((await status()).branch).toBe('rakit/demo/1');
  });

  it('edits made right after the clone move onto the first work branch', async () => {
    write('a.txt', 'edited\n');
    expect(await run({ op: 'branch', name: 'rakit/demo/1', base: 'main' })).toMatchObject({ branch: 'rakit/demo/1' });
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('edited\n');
    expect(await status()).toMatchObject({ branch: 'rakit/demo/1', dirty: true });
  });

  it('the same after the base moved on the server: the branch starts where the edits were made', async () => {
    const cloned = sh('rev-parse', 'HEAD');
    sh('checkout', '-q', '--detach');
    write('a.txt', 'theirs\n');
    sh('-c', 'user.name=T', '-c', 'user.email=t@x', 'commit', '-qam', 'theirs');
    sh('update-ref', 'refs/remotes/origin/main', 'HEAD');
    sh('checkout', '-q', '-');
    write('a.txt', 'edited\n');

    expect(await run({ op: 'branch', name: 'rakit/demo/1', base: 'main' })).toEqual({
      op: 'branch',
      branch: 'rakit/demo/1',
      head: cloned,
    });
    expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('edited\n');
  });

  it('an untracked file the base has too is not-empty, and is left alone', async () => {
    sh('checkout', '-q', '--detach');
    write('b.txt', 'theirs\n');
    sh('add', 'b.txt');
    sh('-c', 'user.name=T', '-c', 'user.email=t@x', 'commit', '-qm', 'theirs');
    sh('update-ref', 'refs/remotes/origin/main', 'HEAD');
    sh('checkout', '-q', '-');
    write('b.txt', 'mine\n');

    await expect(run({ op: 'branch', name: 'rakit/demo/1', base: 'main' })).rejects.toMatchObject({ code: 'not-empty' });
    expect(readFileSync(join(dir, 'b.txt'), 'utf8')).toBe('mine\n');
    expect((await status()).branch).not.toBe('rakit/demo/1');
  });

  it('tracked edits on a commit the base does not contain are still dirty', async () => {
    write('a.txt', 'mine\n');
    await commit('mine');
    write('a.txt', 'more\n');
    await expect(run({ op: 'branch', name: 'rakit/demo/1', base: 'main' })).rejects.toMatchObject({ code: 'dirty' });
    expect((await status()).branch).not.toBe('rakit/demo/1');
  });

  it('two commits fired together through gitLock both resolve without a duplicate', async () => {
    write('b.txt', 'b\n');
    const first = gitLock('id', () => commit('one'));
    const second = gitLock('id', () => commit('two'));
    const results = (await Promise.all([first, second])) as any[];

    expect(results.map((r) => r.committed).sort()).toEqual([false, true]);
    expect(sh('log', '--format=%s')).toBe('one\nfirst');
  });

  it('merge keep leaves the conflict, blocks commit, and continues once resolved', async () => {
    await diverge();
    const before = sh('rev-parse', 'HEAD');
    const merged = (await run({ op: 'merge', base: 'main', author: AUTHOR, onConflict: 'keep' })) as any;
    expect(merged).toEqual({ op: 'merge', merged: false, conflicts: ['a.txt'], head: before });

    await expect(commit('x')).rejects.toMatchObject({ code: 'merging' });
    expect(await status()).toMatchObject({ merging: true, conflicts: ['a.txt'] });

    await expect(run({ op: 'merge-continue', author: AUTHOR })).rejects.toMatchObject({
      code: 'unresolved',
      message: 'a.txt',
    });

    expect(await status()).toMatchObject({ merging: true, conflicts: ['a.txt'] });

    write('a.txt', 'both\n');
    const done = (await run({ op: 'merge-continue', author: AUTHOR })) as any;
    expect(sh('rev-list', '--parents', '-n', '1', done.head).split(' ')).toHaveLength(3);
    expect(sh('log', '-1', '--format=%s')).toBe('Gabung main terbaru');
    expect(await status()).toMatchObject({ merging: false, conflicts: [], dirty: false });
  });

  /** Both sides touch b.txt (mine edits, theirs deletes it); with `withA` they also both edit a.txt. */
  async function modifyDelete(withA: boolean) {
    write('b.txt', 'b\n');
    await commit('add b');
    sh('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await run({ op: 'branch', name: 'rakit/demo/1', base: 'main' });
    write('b.txt', 'mine\n');
    withA && write('a.txt', 'mine\n');
    await commit('mine');
    sh('checkout', '-q', '--detach', 'origin/main');
    sh('rm', '-q', 'b.txt');
    withA && write('a.txt', 'theirs\n');
    sh('-c', 'user.name=T', '-c', 'user.email=t@x', 'commit', '-qam', 'theirs');
    sh('update-ref', 'refs/remotes/origin/main', 'HEAD');
    sh('checkout', '-q', 'rakit/demo/1');
    const merged = (await run({ op: 'merge', base: 'main', author: AUTHOR, onConflict: 'keep' })) as any;
    expect(merged.conflicts).toEqual(withA ? ['a.txt', 'b.txt'] : ['b.txt']);
  }

  it('a modify/delete conflict resolved by removing the file continues', async () => {
    await modifyDelete(false);
    rmSync(join(dir, 'b.txt'));
    const done = (await run({ op: 'merge-continue', author: AUTHOR })) as any;
    expect(sh('rev-list', '--parents', '-n', '1', done.head).split(' ')).toHaveLength(3);
    expect(await status()).toMatchObject({ merging: false, dirty: false });
  });

  it('a marker file next to a removed unmerged path is unresolved', async () => {
    await modifyDelete(true);
    rmSync(join(dir, 'b.txt'));
    await expect(run({ op: 'merge-continue', author: AUTHOR })).rejects.toMatchObject({
      code: 'unresolved',
      message: 'a.txt',
    });
    expect(await status()).toMatchObject({ merging: true, conflicts: ['a.txt', 'b.txt'] });
  });

  it('merge abort leaves a clean tree at the old head', async () => {
    await diverge();
    const before = sh('rev-parse', 'HEAD');
    const merged = (await run({ op: 'merge', base: 'main', author: AUTHOR, onConflict: 'abort' })) as any;
    expect(merged).toMatchObject({ merged: false, conflicts: ['a.txt'] });
    expect(await status()).toMatchObject({ merging: false, dirty: false, head: before });
  });

  it('merge-abort undoes a kept merge', async () => {
    await diverge();
    await run({ op: 'merge', base: 'main', author: AUTHOR, onConflict: 'keep' });
    const aborted = (await run({ op: 'merge-abort' })) as any;
    expect(aborted.head).toBe(sh('rev-parse', 'HEAD'));
    expect(await status()).toMatchObject({ merging: false, dirty: false });
  });

  it('commits keep .env files out but .env.example in, and append the secrets block once, also to an older repository', async () => {
    // An exclude file from before the secrets block existed.
    writeFileSync(join(dir, '.git/info/exclude'), '# rakit defaults\nnode_modules/\n');
    write('.env', 'K=1\n');
    write('.env.local', 'K=2\n');
    write('.env.example', 'K=\n');
    await commit('env');
    await commit('again');

    expect(sh('ls-files').split('\n')).toEqual(['.env.example', 'a.txt']);
    expect(readFileSync(join(dir, '.git/info/exclude'), 'utf8').split('\n').filter((l) => l === '# rakit secrets')).toHaveLength(1);
  });

  const changes = () => run({ op: 'changes' }) as Promise<any>;
  const NOTHING = { op: 'changes', files: [], truncated: false, stat: '', patch: '' };

  it('changes lists what the next commit would hold, without .env, and leaves that commit intact', async () => {
    // Emptied, so only the op's own staging can keep .env out.
    writeFileSync(join(dir, '.git/info/exclude'), '');
    write('a.txt', 'one\ntwo\n');
    write('new é.txt', 'fresh\n');
    write('.env', 'K=hunter2\n');

    const r = await changes();

    expect(r.files).toEqual([
      { status: 'M', path: 'a.txt' },
      { status: 'A', path: 'new é.txt' },
    ]);
    expect(r.truncated).toBe(false);
    expect(r.stat).toContain('2 files changed');
    expect(r.patch).toContain('+two');
    expect(r.patch).not.toContain('.env');
    expect(r.patch).not.toContain('hunter2');

    expect(await commit('next')).toMatchObject({ committed: true });
    expect(sh('-c', 'core.quotePath=false', 'show', '--name-only', '--format=').split('\n')).toEqual(['a.txt', 'new é.txt']);
  });

  it('changes names a tracked .env but keeps its content out of the patch', async () => {
    mkdirSync(join(dir, 'config/.env.d'), { recursive: true });
    write('.env', 'K=old\n');
    write('config/.env.local', 'K=old\n');
    write('config/.env.d/key', 'K=old\n');
    sh('add', '-f', '.env', 'config/.env.local', 'config/.env.d/key');
    sh('-c', 'user.name=T', '-c', 'user.email=t@x', 'commit', '-qm', 'tracked env');
    write('.env', 'K=hunter2\n');
    write('config/.env.local', 'K=swordfish\n');
    write('config/.env.d/key', 'K=marlin\n');
    write('a.txt', 'one\ntwo\n');

    const r = await changes();

    expect(r.files.map((f: any) => f.path)).toEqual(['.env', 'a.txt', 'config/.env.d/key', 'config/.env.local']);
    expect(r.stat).toContain('4 files changed');
    expect(r.patch).toContain('+two');
    expect(r.patch).not.toMatch(/hunter2|swordfish|marlin|diff --git .*\.env/);
  });

  const leftovers = () => readdirSync(join(dir, '.git')).filter((n) => n.startsWith('rakit-changes'));

  it('changes leaves the index alone: a file ignored afterwards stays out of the commit', async () => {
    write('key.pem', 'k\n');
    write('a.txt', 'two\n');
    const before = await status();
    await changes();

    expect(await status()).toEqual(before);
    expect(sh('diff', '--cached', '--name-only')).toBe('');
    expect(leftovers()).toEqual([]);

    write('.gitignore', 'key.pem\n');
    await commit('next');
    expect(sh('ls-files').split('\n')).toEqual(['.gitignore', 'a.txt']);
  });

  it('changes sees what the user took out of the index, and survives a crashed call\'s leftovers', async () => {
    sh('rm', '-q', '--cached', 'a.txt');
    write('.gitignore', 'a.txt\n');
    write('.git/rakit-changes-index', 'junk');
    write('.git/rakit-changes-index.lock', '');

    expect((await changes()).files).toEqual([
      { status: 'A', path: '.gitignore' },
      { status: 'D', path: 'a.txt' },
    ]);
    expect(leftovers()).toEqual([]);
    expect(sh('diff', '--cached', '--name-status')).toBe('D\ta.txt');
  });

  it('changes shows a rename as a delete and an add', async () => {
    sh('mv', 'a.txt', 'b.txt');
    expect((await changes()).files).toEqual([
      { status: 'D', path: 'a.txt' },
      { status: 'A', path: 'b.txt' },
    ]);
  });

  it('changes is empty for a clean tree', async () => {
    expect(await changes()).toEqual(NOTHING);
  });

  it('changes is empty without a repository, and makes none', async () => {
    rmSync(join(dir, '.git'), { recursive: true });
    expect(await changes()).toEqual(NOTHING);
    expect(existsSync(join(dir, '.git'))).toBe(false);
  });

  it('changes is empty during an unresolved merge, which stays unresolved', async () => {
    await diverge();
    await run({ op: 'merge', base: 'main', author: AUTHOR, onConflict: 'keep' });
    expect(await changes()).toEqual(NOTHING);
    expect(await status()).toMatchObject({ merging: true, conflicts: ['a.txt'] });
  });

  it('changes drops a patch beyond the output limit but still lists the file', async () => {
    write('big.txt', 'x'.repeat(63).concat('\n').repeat(32 * 1024));

    const r = await changes();

    expect(r.files).toEqual([{ status: 'A', path: 'big.txt' }]);
    expect(r.patch).toBe('');
    expect(leftovers()).toEqual([]);
  });

  it('an up-to-date merge is merged:true', async () => {
    expect(await run({ op: 'merge', base: 'main', author: AUTHOR, onConflict: 'abort' })).toMatchObject({
      merged: true,
      conflicts: [],
    });
  });
});
