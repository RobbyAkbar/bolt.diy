import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runTemplateInit, type TemplateInitRequest } from '../src/template-init.js';
import { startGitServer } from './git-http-server.js';
import { hasGit, hasHttpBackend, localProvider } from './helpers.js';

const TOKEN = 'glpat-s3cr3t-t0ken-for-spec';
const AUTHOR = { name: 'Ana', email: 'ana@x' };

let base: string;
let project: string;
let helperDir: string;
let seed: string;
let bare: string;
let server: Awaited<ReturnType<typeof startGitServer>>;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd, encoding: 'utf8' }).trim();
const put = (root: string, files: Record<string, string>) => {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
};
const read = (name: string) => readFileSync(join(project, name), 'utf8');
/** Commits what is in the seed and publishes it; the sha. */
const publish = () => {
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'template');
  git(seed, 'push', '-q', bare, 'main');

  return git(seed, 'rev-parse', 'HEAD');
};
const init = (request: Partial<TemplateInitRequest>, opts = {}) =>
  runTemplateInit(
    localProvider(project, helperDir),
    'id',
    {
      slug: 'tpl', sha: 'builtin-1', author: AUTHOR, source: null, generator: null,
      variableFiles: [], values: {}, setup: [], requires: [], ...request,
    },
    { projectDir: project, scratchDir: join(helperDir, 'scratch'), ...opts },
  );
const fromRepo = (sha: string, request: Partial<TemplateInitRequest> = {}, subdir = '', opts = {}) => {
  const authHeader = `Authorization: Basic ${Buffer.from(`oauth2:${TOKEN}`).toString('base64')}`;

  return init({ sha, source: { remote: { url: `${server.url}/repo.git`, authHeader }, subdir }, ...request }, opts);
};
const committed = () => git(project, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n');

describe.skipIf(!hasGit || !hasHttpBackend)('runTemplateInit with real git', () => {
  beforeEach(async () => {
    base = mkdtempSync(join(tmpdir(), 'rakit-template-'));
    project = join(base, 'project');
    helperDir = join(base, 'helper');
    seed = join(base, 'seed');
    bare = join(base, 'srv', 'repo.git');
    [project, helperDir].forEach((d) => mkdirSync(d));
    git(base, 'init', '-q', '--bare', '-b', 'main', bare);
    git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    git(base, 'init', '-q', '-b', 'main', seed);
    server = await startGitServer({ root: join(base, 'srv'), user: 'oauth2', token: TOKEN });
  });

  afterEach(async () => {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  });

  it('puts the files in, fills the variables and makes the first commit', async () => {
    put(seed, { 'README.md': '# {{APP_NAME}} {{OTHER}}\n', '.rakit/template.json': '{}', '.rakit/rules.md': 'r', 'b.txt': '{{APP_NAME}}' });
    const sha = publish();
    const { head } = await fromRepo(sha, { variableFiles: ['README.md', 'gone.txt'], values: { APP_NAME: 'CutiKaryawan' } });

    expect(read('README.md')).toBe('# CutiKaryawan {{OTHER}}\n');
    expect(read('b.txt')).toBe('{{APP_NAME}}');
    expect(committed()).toEqual(['.rakit/rules.md', 'README.md', 'b.txt']);
    expect(existsSync(join(project, '.rakit/template.json'))).toBe(false);
    expect(git(project, 'log', '--format=%H|%s|%an|%ae')).toBe(`${head}|Dari template tpl@${sha}|Ana|ana@x`);
    expect(readdirSync(helperDir)).toEqual([]);
    expect(readFileSync(join(project, '.git/config'), 'utf8')).not.toContain('url');
  });

  it('subdir: only that folder lands, at the root', async () => {
    put(seed, { 'top.txt': 't', 'apps/web/index.html': 'w', 'apps/web/.rakit/template.json': '{}' });
    await fromRepo(publish(), {}, 'apps/web');
    expect(committed()).toEqual(['index.html']);
    expect(existsSync(join(project, 'top.txt'))).toBe(false);

    // The manifest was its only file: no empty folder is left behind.
    expect(existsSync(join(project, '.rakit'))).toBe(false);
  });

  it('the pinned commit lands, not the branch tip', async () => {
    put(seed, { 'a.txt': 'old' });
    const old = publish();
    put(seed, { 'a.txt': 'new', 'b.txt': 'b' });
    publish();
    await fromRepo(old);
    expect(read('a.txt')).toBe('old');
    expect(committed()).toEqual(['a.txt']);
  });

  it.each([
    ['a symlink out of the clone', 'out'],
    ['a path through that symlink', 'out/ssl'],
    ['a symlink to a folder whose name is trimmed to another symlink', 'odd'],
    ['a file', 'a.txt'],
    ['missing', 'nope'],
  ])('subdir that is %s → no-subdir, folder empty', async (_name, subdir) => {
    put(seed, { 'a.txt': 'a', 'real /x.txt': 'x' });
    symlinkSync('/etc', join(seed, 'out'));
    symlinkSync('/etc', join(seed, 'real'));
    symlinkSync('real ', join(seed, 'odd'));
    await expect(fromRepo(publish(), {}, subdir)).rejects.toMatchObject({ code: 'no-subdir' });
    expect(readdirSync(project)).toEqual([]);
  });

  it('variableFiles never lead outside the project or into a huge file', async () => {
    const outside = join(base, 'outside');
    put(outside, { 'f.txt': '{{A}}' });
    symlinkSync(join(outside, 'f.txt'), join(seed, 'link'));
    symlinkSync(outside, join(seed, 'dir'));
    put(seed, { 'huge.txt': '{{A}}', 'inside.txt': '{{A}}' });
    truncateSync(join(seed, 'huge.txt'), 1024 * 1024 + 1);
    await fromRepo(publish(), {
      variableFiles: ['link', 'dir/f.txt', '../outside/f.txt', join(outside, 'f.txt'), '.', 'huge.txt', 'inside.txt'],
      values: { A: 'changed' },
    });
    expect(readFileSync(join(outside, 'f.txt'), 'utf8')).toBe('{{A}}');
    expect(read('huge.txt').slice(0, 5)).toBe('{{A}}');
    expect(read('inside.txt')).toBe('changed');
  });

  it('variables replace in one pass, leave every other byte alone and skip a binary file', async () => {
    const latin = Buffer.from([0xe9, 0xff, 0x20]);
    const binary = Buffer.concat([Buffer.from([0xff, 0x00, 0xfe]), Buffer.from('{{A}}')]);
    writeFileSync(join(seed, 'latin1.txt'), Buffer.concat([latin, Buffer.from('{{A}}{{B}}')]));
    writeFileSync(join(seed, 'x.bin'), binary);
    await fromRepo(publish(), { variableFiles: ['latin1.txt', 'x.bin'], values: { A: '{{B}}$&', B: 'é' } });
    expect(readFileSync(join(project, 'latin1.txt'))).toEqual(Buffer.concat([latin, Buffer.from('{{B}}$&é')]));
    expect(readFileSync(join(project, 'x.bin'))).toEqual(binary);
  });

  it('a .rakit that is a symlink does not land, and nothing behind it is touched', async () => {
    const outside = join(base, 'outside');
    put(outside, { 'template.json': 'keep' });
    symlinkSync(outside, join(seed, '.rakit'));
    put(seed, { 'a.txt': 'a' });
    await fromRepo(publish());
    expect(readdirSync(outside)).toEqual(['template.json']);
    expect(committed()).toEqual(['a.txt']);
  });

  it('a refused token → auth, the token in no part of the error, the folder empty', async () => {
    put(seed, { 'a.txt': 'a' });
    const authHeader = `Authorization: Basic ${Buffer.from('oauth2:wrong-token').toString('base64')}`;
    const error = await init({
      sha: publish(), source: { remote: { url: `${server.url}/repo.git`, authHeader }, subdir: '' },
    }).catch((e) => e);
    expect(error).toMatchObject({ code: 'auth' });
    expect(`${error.stack} ${error.detail}`).not.toMatch(/wrong-token|b2F1dGgy/);
    expect(readdirSync(project)).toEqual([]);
  });

  it('a commit the server does not have → no-sha', async () => {
    put(seed, { 'a.txt': 'a' });
    publish();
    await expect(fromRepo('1'.repeat(40))).rejects.toMatchObject({ code: 'no-sha' });
  });

  const generator = ['node', '-e', 'require("fs").writeFileSync("app.txt", process.argv[1])', 'CutiKaryawan'];

  it('generator: its files and those of setup are in the first commit', async () => {
    await init({ slug: 'gen', generator, setup: ['echo ok > setup.txt'] });
    expect(read('app.txt')).toBe('CutiKaryawan');
    expect(committed()).toEqual(['app.txt', 'setup.txt']);
    expect(git(project, 'log', '--format=%s')).toBe('Dari template gen@builtin-1');
  });

  it.each([
    ['prints without end', 'console.log("noise ".repeat(1000)); setInterval(() => console.log("noise ".repeat(1000)), 1)'],
    ['never exits', 'console.log("noise"); setInterval(() => 0, 1000)'],
  ])('a generator that %s is ended by the deadline, tail kept, folder emptied', async (_name, code) => {
    const error = await init(
      { generator: ['node', '-e', `require("fs").writeFileSync("half.txt", ""); ${code}`] },
      { deadlineMs: 3_000 },
    ).catch((e) => e);
    expect(error).toMatchObject({ code: 'timeout' });
    expect(error.detail).toMatch(/noise$/);
    expect(error.detail.length).toBeLessThanOrEqual(2000);
    expect(readdirSync(project)).toEqual([]);
  });

  it('a generator that commits on its own still gives one first commit, by the author', async () => {
    const own = `const git = (...a) => require("child_process").execFileSync("git", ["-c", "user.name=G", "-c", "user.email=g@x", ...a]);
      require("fs").writeFileSync("app.txt", "x"); git("init", "-q"); git("add", "-A"); git("commit", "-qm", "scaffold");`;
    const { head } = await init({ slug: 'gen', generator: ['node', '-e', own] });
    expect(git(project, 'log', '--all', '--format=%H|%s|%an|%ae')).toBe(`${head}|Dari template gen@builtin-1|Ana|ana@x`);
    expect(committed()).toEqual(['app.txt']);
  });

  it('source: a setup that never exits is ended by the deadline and the committed project stays', async () => {
    put(seed, { 'a.txt': 'a' });
    const hang = 'echo started; exec sleep 600';
    const { head, setupFailed } = await fromRepo(publish(), { setup: [hang, 'touch second'] }, '', { deadlineMs: 4_000 });
    expect(setupFailed).toMatchObject({ command: hang, tail: expect.stringMatching(/started$/) });
    expect(git(project, 'rev-parse', 'HEAD')).toBe(head);
    expect(readdirSync(project).sort()).toEqual(['.git', 'a.txt']);
  });

  it('generator: a setup that never exits is ended by the deadline, folder emptied', async () => {
    const error = await init({ generator, setup: ['echo started; exec sleep 600'] }, { deadlineMs: 3_000 }).catch((e) => e);
    expect(error).toMatchObject({ code: 'timeout' });
    expect(error.detail).toMatch(/started$/);
    expect(readdirSync(project)).toEqual([]);
  });

  it('existing requirements survive both paths, also against a template that ships its own, and are committed', async () => {
    const mine = { '.rakit/requirements.json': '{"mine":1}' };
    put(seed, { 'a.txt': 'a', '.rakit/requirements.json': '{"theirs":1}' });
    const sha = publish();

    put(project, mine);
    await fromRepo(sha);
    expect(read('.rakit/requirements.json')).toBe('{"mine":1}');
    expect(committed()).toEqual(['.rakit/requirements.json', 'a.txt']);

    rmSync(project, { recursive: true });
    put(project, mine);
    await init({ generator });
    expect(read('.rakit/requirements.json')).toBe('{"mine":1}');
    expect(committed()).toEqual(['.rakit/requirements.json', 'app.txt']);

    rmSync(project, { recursive: true });
    put(project, mine);
    await expect(init({ generator, setup: ['exit 3'] })).rejects.toMatchObject({ code: 'setup-failed' });
    expect(readdirSync(project)).toEqual(['.rakit']);
    expect(read('.rakit/requirements.json')).toBe('{"mine":1}');
  });

  it('refuses a folder with files or a repository and leaves it as it is', async () => {
    put(project, { 'left.txt': 'l' });
    await expect(init({ generator })).rejects.toMatchObject({ code: 'not-empty' });
    git(project, 'init', '-q');
    await expect(init({ generator, replace: true })).rejects.toMatchObject({ code: 'has-repo' });
    expect(readdirSync(project).sort()).toEqual(['.git', 'left.txt']);
  });

  it('replace: what was there is gone, the template is in', async () => {
    put(project, { 'left.txt': 'l', '.rakit/run.json': '{}' });
    put(seed, { 'a.txt': 'a' });
    await fromRepo(publish(), { replace: true });
    expect(existsSync(join(project, 'left.txt'))).toBe(false);
    expect(existsSync(join(project, '.rakit/run.json'))).toBe(false);
    expect(committed()).toEqual(['a.txt']);
  });
});
