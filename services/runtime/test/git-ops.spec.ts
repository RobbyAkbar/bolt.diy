import { describe, expect, it, vi } from 'vitest';
import { GIT_DEADLINE_MS, GitRequestError, GitStateError, gitLock, isBaseBranch, parseGitRequest, runGit } from '../src/git-ops.js';

const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const AUTHOR = { name: 'Ana', email: 'ana@x' };
const PREFIX = ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.directory=/home/project'];
const ENSURE =
  "sh -c mkdir -p .git/info && { grep -qxF '# rakit defaults' .git/info/exclude 2>/dev/null || cat >> .git/info/exclude; }";
const ENSURE_SECRETS =
  "sh -c mkdir -p .git/info && { grep -qxF '# rakit secrets' .git/info/exclude 2>/dev/null || cat >> .git/info/exclude; }";
const NESTED = (path: string) =>
  `Folder "${path}" has a git repository of its own, so its contents cannot be saved as a version. Delete the .git folder inside it, then save again.`;

type Reply = { code?: number; out?: string };

/** Records argv; `script` maps a git subcommand line (argv after the prefix, -c pairs dropped) to its reply. */
function fakeProvider(script: Record<string, Reply | Reply[]>) {
  const calls: string[][] = [];
  const exec = vi.fn(async (_id: string, argv: string[]) => {
    calls.push(argv);
    const key = argv[0] === 'git' ? sub(argv) : argv.join(' ');
    const entry = { 'rev-parse -q --verify MERGE_HEAD': { code: 1 }, ...script }[key];
    const reply = (Array.isArray(entry) ? entry.shift() : entry) ?? {};
    return {
      write: vi.fn(),
      end: vi.fn(),
      onData: (cb: (c: Uint8Array) => void) => {
        // The real session replays chunks emitted before the listener attached.
        cb(new TextEncoder().encode(reply.out ?? ''));
      },
      exit: Promise.resolve(reply.code ?? 0),
      resize: vi.fn(),
      kill: vi.fn(async () => undefined),
    };
  });

  return { provider: { exec } as any, calls, subs: () => calls.map(sub) };
}

function sub(argv: string[]) {
  if (argv[0] !== 'git') {
    return argv.join(' ');
  }

  const rest = argv.slice(PREFIX.length);

  while (rest[0] === '-c') {
    rest.splice(0, 2);
  }

  return rest.join(' ');
}

describe('parseGitRequest', () => {
  it.each([
    [{ op: 'nope' }],
    [null],
    [{ op: 'show', sha: 'HEAD' }],
    [{ op: 'show', sha: '-x' }],
    [{ op: 'show', sha: 'abc' }],
    [{ op: 'log', limit: 0 }],
    [{ op: 'log', limit: 101 }],
    [{ op: 'log', limit: '5' }],
    [{ op: 'commit', message: 'a\nb', author: AUTHOR }],
    [{ op: 'commit', message: ' \u0007 ', author: AUTHOR }],
    [{ op: 'commit', message: 'ok' }],
    [{ op: 'restore', sha: SHA }],
    [{ op: 'commit', message: 'm', author: { name: '-x', email: 'a@b' } }],
    [{ op: 'commit', message: 'm', author: { name: 'A', email: '-a@b' } }],
    [{ op: 'commit', message: 'm', author: { name: 'A', email: 'a'.repeat(101) } }],
  ])('rejects %j', (body) => {
    expect(() => parseGitRequest(body)).toThrow(GitRequestError);
  });

  it('cleans author fields', () => {
    expect(parseGitRequest({ op: 'commit', message: 'm', author: { name: 'A <b>\n', email: 'a@b' } })).toEqual({
      op: 'commit',
      message: 'm',
      author: { name: 'A b', email: 'a@b' },
    });
  });

  it('keeps < and > in a message', () => {
    expect((parseGitRequest({ op: 'commit', message: 'fix a<b', author: AUTHOR }) as any).message).toBe('fix a<b');
  });

  it('accepts changes', () => {
    expect(parseGitRequest({ op: 'changes' })).toEqual({ op: 'changes' });
  });

  it('accepts a valid log and show', () => {
    expect(parseGitRequest({ op: 'log', limit: 100 })).toEqual({ op: 'log', limit: 100 });
    expect(parseGitRequest({ op: 'show', sha: SHA.toUpperCase() })).toEqual({ op: 'show', sha: SHA });
  });
});

describe('runGit', () => {
  it('changes caps the file list and cuts the patch', async () => {
    const { provider } = fakeProvider({
      'diff --cached --quiet': { code: 1 },
      'diff --cached --no-renames --name-status': {
        out: ['warning: LF will be replaced by CRLF', ...Array.from({ length: 501 }, (_, i) => `A\tf${i}`)].join('\n'),
      },
      'diff --cached --no-renames --shortstat': { out: '501 files changed\nwarning: noise' },
      'diff --cached --no-renames --no-color --no-ext-diff --no-textconv --unified=1 -- . :(exclude,glob)**/.env :(exclude,glob)**/.env/** :(exclude,glob)**/.env.* :(exclude,glob)**/.env.*/**': { out: 'x'.repeat(70_000) },
    });
    const r = (await runGit(provider, 'id', { op: 'changes' })) as any;

    expect(r.files).toHaveLength(500);
    expect(r.files[0]).toEqual({ status: 'A', path: 'f0' });
    expect(r.stat).toBe('501 files changed');
    expect(r.truncated).toBe(true);
    expect(r.patch).toHaveLength(65_536);
  });

  it('reports an uninitialised workspace', async () => {
    const { provider } = fakeProvider({ 'rev-parse --git-dir': { code: 128 } });
    expect(await runGit(provider, 'id', { op: 'status' })).toEqual({
      op: 'status',
      initialized: false,
      head: null,
      dirty: false,
      branch: null,
      merging: false,
      conflicts: [],
    });
    expect(await runGit(provider, 'id', { op: 'log' })).toEqual({ op: 'log', commits: [] });
  });

  it('reports head and dirtiness', async () => {
    const { provider } = fakeProvider({
      'rev-parse --git-dir': { out: '.git\n' },
      'rev-parse --verify --quiet HEAD': { out: SHA + '\n' },
      '--no-optional-locks status --porcelain': { out: ' M a.ts\n' },
      'symbolic-ref --short -q HEAD': { out: 'rakit/demo/1\n' },
      'rev-parse -q --verify MERGE_HEAD': { out: SHA },
      'diff --name-only --diff-filter=U': { out: 'a.ts\nb.ts\n' },
    });
    expect(await runGit(provider, 'id', { op: 'status' })).toEqual({
      op: 'status',
      initialized: true,
      head: SHA,
      dirty: true,
      branch: 'rakit/demo/1',
      merging: true,
      conflicts: ['a.ts', 'b.ts'],
    });
  });

  it('status has no branch when detached', async () => {
    const { provider } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'symbolic-ref --short -q HEAD': { code: 1 },
    });
    expect(((await runGit(provider, 'id', { op: 'status' })) as any).branch).toBeNull();
  });

  it('every command carries the safe prefix and the message stays its own element', async () => {
    const { provider, calls } = fakeProvider({
      'rev-parse --git-dir': { code: 128 },
      'diff --cached --quiet': { code: 1 },
      'rev-parse --verify --quiet HEAD': [{ code: 1 }, { out: SHA + '\n' }],
    });
    await runGit(provider, 'id', { op: 'commit', message: 'hello; rm -rf /', author: AUTHOR });

    for (const argv of calls.filter((a) => a[0] === 'git')) {
      expect(argv.slice(0, PREFIX.length)).toEqual(PREFIX);
    }

    const commit = calls.find((a) => a.includes('commit'))!;
    expect(commit[commit.indexOf('-m') + 1]).toBe('hello; rm -rf /');
    expect(calls.flat().filter((a) => a.includes('hello'))).toEqual(['hello; rm -rf /']);
  });

  it('initialises, excludes and commits with the author only on the commit', async () => {
    const { provider, calls, subs } = fakeProvider({
      'rev-parse --git-dir': { code: 128 },
      'diff --cached --quiet': { code: 1 },
      'rev-parse --verify --quiet HEAD': { out: SHA + '\n' },
    });
    const result = await runGit(provider, 'id', { op: 'commit', message: 'm', author: AUTHOR });
    expect(result).toEqual({ op: 'commit', committed: true, head: SHA });

    const s = subs().filter((x) => !x.startsWith('rev-parse'));
    expect(s.slice(0, 4)).toEqual(['init -b main', ENSURE, ENSURE_SECRETS, 'add -A']);

    const ensure = (provider.exec.mock.calls as any[]).find((c) => c[1].join(' ') === ENSURE)!;
    expect(ensure[2]).toEqual({ cwd: '/home/project', stdin: true });

    const withAuthor = calls.filter((a) => a.includes('user.name=Ana'));
    expect(withAuthor).toHaveLength(1);
    expect(withAuthor[0]).toContain('user.email=ana@x');
    expect(withAuthor[0]).toContain('commit');
  });

  it.each([
    ['init', { 'init -b main': { code: 1 } }, /git init failed/],
    ['the exclude append', { [ENSURE]: { code: 1 } }, /git exclude failed/],
  ])('a failing %s rejects before add or commit', async (_n, extra, error) => {
    const { provider, subs } = fakeProvider({ 'rev-parse --git-dir': { code: 128 }, ...extra });
    await expect(runGit(provider, 'id', { op: 'commit', message: 'm', author: AUTHOR })).rejects.toThrow(error);
    expect(subs().some((x) => x.startsWith('add') || x.startsWith('commit'))).toBe(false);
  });

  it('ensures the exclude list before add on an existing repository too', async () => {
    const { provider, subs } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'diff --cached --quiet': { code: 1 },
      'rev-parse --verify --quiet HEAD': { out: SHA },
    });
    await runGit(provider, 'id', { op: 'commit', message: 'm', author: AUTHOR });
    const s = subs();
    expect(s).not.toContain('init -b main');
    expect(s.indexOf(ENSURE)).toBeGreaterThan(-1);
    expect(s.indexOf(ENSURE)).toBeLessThan(s.indexOf('add -A'));
  });

  it('the default exclude list starts with the marker and leaves bin/ alone', async () => {
    const { provider } = fakeProvider({ 'rev-parse --git-dir': { out: '.git' }, 'diff --cached --quiet': { code: 0 } });
    let stdin = '';
    const exec = provider.exec.getMockImplementation()!;
    provider.exec.mockImplementation(async (...args: any[]) => {
      const session: any = await (exec as any)(...args);
      session.write = (text: string) => (stdin += text);
      return session;
    });
    await runGit(provider, 'id', { op: 'commit', message: 'm', author: AUTHOR });
    const lines = stdin.split('\n').filter(Boolean);
    expect(lines[0]).toBe('# rakit defaults');
    expect(lines).toContain('node_modules/');
    expect(lines).not.toContain('bin/');
    expect(lines.slice(lines.indexOf('# rakit secrets'))).toEqual(['# rakit secrets', '.env', '.env.*', '!.env.example']);
  });

  it('commits pass the gc settings right after the prefix', async () => {
    const { provider, calls } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'diff --cached --quiet': { code: 1 },
      'rev-parse --verify --quiet HEAD': { out: SHA },
    });
    await runGit(provider, 'id', { op: 'commit', message: 'm', author: AUTHOR });
    const commit = calls.find((a) => a.includes('commit'))!;
    expect(commit.slice(PREFIX.length, PREFIX.length + 4)).toEqual(['-c', 'gc.auto=64', '-c', 'gc.autoDetach=false']);
  });

  it('refuses a folder with its own repository and unstages', async () => {
    const base = { 'rev-parse --git-dir': { out: '.git' }, 'diff --cached --quiet': { code: 1 } };
    const w = fakeProvider({
      ...base,
      'add -A': { out: 'warning: adding embedded git repository: sub\nhint: You have added another repository' },
    });
    const err = await runGit(w.provider, 'id', { op: 'commit', message: 'm', author: AUTHOR }).catch((e) => e);
    expect(err).toBeInstanceOf(GitRequestError);
    expect(err.message).toBe(NESTED('sub'));
    expect(w.subs()).toContain('reset -q');
    expect(w.subs().some((x) => x.startsWith('commit'))).toBe(false);

    const a = fakeProvider({ ...base, 'add -A': { code: 128, out: "error: 'x/' does not have a commit checked out\nfatal: adding files failed" } });
    const err2 = await runGit(a.provider, 'id', { op: 'commit', message: 'm', author: AUTHOR }).catch((e) => e);
    expect(err2).toBeInstanceOf(GitRequestError);
    expect(err2.message).toBe(NESTED('x'));
    expect(a.subs()).toContain('reset -q');
    expect(a.subs().some((x) => x.startsWith('commit'))).toBe(false);
  });

  it('adds with the embedded-repository advice forced on and never lists the index', async () => {
    const { provider, calls, subs } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'diff --cached --quiet': { code: 1 },
      'rev-parse --verify --quiet HEAD': { out: SHA },
    });
    await runGit(provider, 'id', { op: 'commit', message: 'm', author: AUTHOR });
    const add = calls.find((a) => a.includes('add'))!;
    expect(add.slice(PREFIX.length, PREFIX.length + 2)).toEqual(['-c', 'advice.addEmbeddedRepo=true']);
    expect(subs().some((x) => x.startsWith('ls-files'))).toBe(false);
  });

  it('the pre-restore commit refuses a nested repository too', async () => {
    const { provider, subs } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      [`rev-parse --verify --quiet ${SHA}^{commit}`]: { out: SHA },
      'status --porcelain': { out: '?? sub/\n' },
      'add -A': { out: 'warning: adding embedded git repository: sub/' },
    });
    await expect(runGit(provider, 'id', { op: 'restore', sha: SHA, author: AUTHOR })).rejects.toThrow(NESTED('sub'));
    expect(subs().some((x) => x.startsWith('read-tree') || x.startsWith('commit'))).toBe(false);
  });

  it('a failing command reports a short single line', async () => {
    const out = Array.from({ length: 100 }, (_, i) => `line ${i} ` + 'y'.repeat(50)).join('\n');
    const { provider } = fakeProvider({ 'rev-parse --git-dir': { out: '.git' }, 'add -A': { code: 128, out } });
    const err = await runGit(provider, 'id', { op: 'commit', message: 'm', author: AUTHOR }).catch((e) => e);
    expect(out.length).toBeGreaterThan(5000);
    expect(err.message.length).toBeLessThanOrEqual(300);
    expect(err.message).not.toContain('\n');
    expect(err.message).toMatch(/^git add failed \(exit 128\): line 0/);
  });

  it('times out a hanging command and kills it once', async () => {
    const kill = vi.fn(async () => undefined);
    const provider = {
      exec: vi.fn(async () => ({
        write: vi.fn(),
        end: vi.fn(),
        onData: vi.fn(),
        exit: new Promise<number>(() => undefined),
        resize: vi.fn(),
        kill,
      })),
    } as any;
    await expect(runGit(provider, 'id', { op: 'status' }, { deadlineMs: 20 })).rejects.toThrow(/timed out/);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(GIT_DEADLINE_MS).toBe(90_000);
  });

  it('times out when opening the session hangs', async () => {
    const provider = { exec: vi.fn(() => new Promise(() => undefined)) } as any;
    await expect(runGit(provider, 'id', { op: 'status' }, { deadlineMs: 20 })).rejects.toThrow(/timed out/);
  });

  it('kills an overflowing command once', async () => {
    const kill = vi.fn(async () => undefined);
    const provider = {
      exec: vi.fn(async () => ({
        write: vi.fn(),
        end: vi.fn(),
        onData: (cb: (c: Uint8Array) => void) => {
          for (let i = 0; i < 3; i++) {
            cb(new Uint8Array(1024 * 1024));
          }
        },
        exit: new Promise<number>(() => undefined),
        resize: vi.fn(),
        kill,
      })),
    } as any;
    await expect(runGit(provider, 'id', { op: 'status' })).rejects.toThrow(/larger than/);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it('only trusts a full sha on the last line of rev-parse', async () => {
    const ok = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'rev-parse --verify --quiet HEAD': { out: `warning: something\n${SHA}\n` },
    });
    expect(((await runGit(ok.provider, 'id', { op: 'status' })) as any).head).toBe(SHA);
    const bad = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'rev-parse --verify --quiet HEAD': { out: `${SHA}\nwarning: something` },
    });
    expect(((await runGit(bad.provider, 'id', { op: 'status' })) as any).head).toBeNull();
  });

  it('restore without a valid head afterwards is an error', async () => {
    const { provider } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      [`rev-parse --verify --quiet ${SHA}^{commit}`]: { out: SHA },
      'status --porcelain': { out: '' },
      [`rev-parse ${SHA}^{tree}`]: { out: 'T1' },
      'rev-parse HEAD^{tree}': { out: 'T1' },
      'rev-parse --verify --quiet HEAD': { out: 'nonsense' },
    });
    const err = await runGit(provider, 'id', { op: 'restore', sha: SHA, author: AUTHOR }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(GitRequestError);
  });

  it('a failing add or diff is an error, not a change', async () => {
    const base = { 'rev-parse --git-dir': { out: '.git' } };
    const a = fakeProvider({ ...base, 'add -A': { code: 128 } });
    await expect(runGit(a.provider, 'id', { op: 'commit', message: 'm', author: AUTHOR })).rejects.toThrow(/git add/);
    const d = fakeProvider({ ...base, 'diff --cached --quiet': { code: 128 } });
    await expect(runGit(d.provider, 'id', { op: 'commit', message: 'm', author: AUTHOR })).rejects.toThrow(/git diff/);
  });

  it('commits nothing when nothing is staged', async () => {
    const { provider, subs } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'diff --cached --quiet': { code: 0 },
      'rev-parse --verify --quiet HEAD': { out: SHA },
    });
    expect(await runGit(provider, 'id', { op: 'commit', message: 'm', author: AUTHOR })).toEqual({
      op: 'commit',
      committed: false,
      head: SHA,
    });
    expect(subs().some((x) => x.startsWith('commit'))).toBe(false);
  });

  it('restore of a dirty tree saves it first, then reads the tree, then commits', async () => {
    const { provider, subs } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'rev-parse --verify --quiet aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa^{commit}': { out: SHA },
      'status --porcelain': { out: ' M a\n' },
      'diff --cached --quiet': { code: 1 },
      [`rev-parse ${SHA}^{tree}`]: { out: 'T1' },
      'rev-parse HEAD^{tree}': { out: 'T2' },
      'rev-parse --verify --quiet HEAD': { out: SHA2 },
    });
    const result = await runGit(provider, 'id', { op: 'restore', sha: SHA, author: AUTHOR });
    expect(result).toEqual({ op: 'restore', restored: true, head: SHA2 });

    const { calls } = { calls: subs() };
    const msgs = (provider.exec.mock.calls as any[]).map((c) => c[1] as string[]).filter((a) => a.includes('commit'));
    expect(msgs.map((a) => a[a.indexOf('-m') + 1])).toEqual([
      'Automatic save before restoring a version',
      'Restore version aaaaaaa',
    ]);
    const idx = (p: string) => calls.findIndex((x) => x.startsWith(p));
    expect(idx('read-tree --reset -u ' + SHA)).toBeGreaterThan(idx('commit'));
    expect(calls.lastIndexOf(calls.filter((x) => x.startsWith('commit')).at(-1)!)).toBeGreaterThan(idx('read-tree'));
  });

  it('restore to the same tree changes nothing', async () => {
    const { provider, subs } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'rev-parse --verify --quiet aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa^{commit}': { out: SHA },
      'status --porcelain': { out: '' },
      [`rev-parse ${SHA}^{tree}`]: { out: 'T1' },
      'rev-parse HEAD^{tree}': { out: 'T1' },
      'rev-parse --verify --quiet HEAD': { out: SHA2 },
    });
    expect(await runGit(provider, 'id', { op: 'restore', sha: SHA, author: AUTHOR })).toEqual({
      op: 'restore',
      restored: false,
      head: SHA2,
    });
    expect(subs().some((x) => x.startsWith('read-tree'))).toBe(false);
  });

  it('refuses an unknown sha', async () => {
    const { provider } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'rev-parse --verify --quiet aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa^{commit}': { code: 1 },
    });
    await expect(runGit(provider, 'id', { op: 'show', sha: SHA })).rejects.toThrow(GitRequestError);
    await expect(runGit(provider, 'id', { op: 'restore', sha: SHA, author: AUTHOR })).rejects.toThrow(GitRequestError);
  });

  it('parses the log', async () => {
    const { provider } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'log -n 50 --format=%H%x1f%s%x1f%an%x1f%aI': {
        out:
          `${SHA}\x1ffirst\x1fAna\x1f2026-12-22T10:00:00+07:00\n${SHA2}\x1fsecond\x1fBo\x1f2026-12-21T09:00:00Z\n` +
          `${SHA}\x1fsub\x1fject\x1fAna\x1f2026-12-20T09:00:00Z\nwarning: noise\nabc\x1fs\x1fa\x1f2026\n`,
      },
    });
    expect(await runGit(provider, 'id', { op: 'log' })).toEqual({
      op: 'log',
      commits: [
        { sha: SHA, subject: 'first', authorName: 'Ana', at: '2026-12-22T10:00:00+07:00' },
        { sha: SHA2, subject: 'second', authorName: 'Bo', at: '2026-12-21T09:00:00Z' },
      ],
    });
  });

  it('lists changed files of a commit, capped at 500', async () => {
    const lines = Array.from({ length: 501 }, (_, i) => `M\tf${i}`).join('\n');
    const { provider } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'rev-parse --verify --quiet aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa^{commit}': { out: SHA },
      [`show --name-status --format= ${SHA}`]: { out: lines + '\nR100\told\tnew\n' },
    });
    const result: any = await runGit(provider, 'id', { op: 'show', sha: SHA });
    expect(result.files).toHaveLength(500);
    expect(result.truncated).toBe(true);
    expect(result.files[0]).toEqual({ path: 'f0', status: 'M' });
  });

  it('fails plainly when output exceeds 1 MiB', async () => {
    const { provider } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'log -n 50 --format=%H%x1f%s%x1f%an%x1f%aI': { out: 'x'.repeat(1024 * 1024 + 1) },
    });
    await expect(runGit(provider, 'id', { op: 'log' })).rejects.toThrow(/larger than/);
  });
});

describe('parseGitRequest branch and merge', () => {
  const NAME = 'rakit/demo/1';

  it.each([
    [{ op: 'branch', name: 'main', base: 'main' }],
    [{ op: 'branch', name: 'rakit/x', base: 'main' }],
    [{ op: 'branch', name: 'rakit/X/1', base: 'main' }],
    [{ op: 'branch', name: 'rakit/a/0', base: 'main' }],
    [{ op: 'branch', name: 'rakit/a/1/..', base: 'main' }],
    [{ op: 'branch', name: NAME, base: '-x' }],
    [{ op: 'branch', name: NAME, base: 'a..b' }],
    [{ op: 'branch', name: NAME, base: 'a//b' }],
    [{ op: 'branch', name: NAME, base: 'x.lock' }],
    [{ op: 'branch', name: NAME, base: NAME }],
    [{ op: 'merge', base: 'main', author: AUTHOR, onConflict: 'x' }],
    [{ op: 'merge', base: 'main', author: AUTHOR }],
    [{ op: 'merge', base: '-x', author: AUTHOR, onConflict: 'keep' }],
    [{ op: 'merge', base: 'main', onConflict: 'keep' }],
    [{ op: 'merge-continue' }],
  ])('rejects %j', (body) => {
    expect(() => parseGitRequest(body)).toThrow(GitRequestError);
  });

  it('accepts valid requests', () => {
    expect(parseGitRequest({ op: 'branch', name: NAME, base: 'release/1.0' })).toEqual({ op: 'branch', name: NAME, base: 'release/1.0' });
    expect(parseGitRequest({ op: 'merge', base: 'main', author: AUTHOR, onConflict: 'abort' })).toEqual({
      op: 'merge',
      base: 'main',
      author: AUTHOR,
      onConflict: 'abort',
    });
    expect(parseGitRequest({ op: 'merge-abort' })).toEqual({ op: 'merge-abort' });
    expect(isBaseBranch('a'.repeat(101))).toBe(false);
  });
});

describe('merge guard and busy', () => {
  it.each([
    ['commit', { op: 'commit', message: 'm', author: AUTHOR }],
    ['restore', { op: 'restore', sha: SHA, author: AUTHOR }],
  ] as const)('%s during a merge is refused before anything is staged', async (_n, request) => {
    const { provider, subs } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'rev-parse -q --verify MERGE_HEAD': { out: SHA },
    });
    const err = await runGit(provider, 'id', request).catch((e) => e);
    expect(err).toBeInstanceOf(GitStateError);
    expect(err.code).toBe('merging');
    expect(err.message).toBe('The merge is not finished');
    expect(subs().some((x) => x.startsWith('add') || x.startsWith('commit') || x.startsWith('read-tree'))).toBe(false);
  });

  it('an index.lock failure is busy', async () => {
    const { provider } = fakeProvider({
      'rev-parse --git-dir': { out: '.git' },
      'add -A': { code: 128, out: "fatal: Unable to create '/home/project/.git/index.lock': File exists." },
    });
    const err = await runGit(provider, 'id', { op: 'commit', message: 'm', author: AUTHOR }).catch((e) => e);
    expect(err).toBeInstanceOf(GitStateError);
    expect(err.code).toBe('busy');
  });

  it('status does not take optional locks', async () => {
    const { provider, calls } = fakeProvider({ 'rev-parse --git-dir': { out: '.git' } });
    await runGit(provider, 'id', { op: 'status' });
    expect(calls.some((a) => a.includes('--no-optional-locks') && a.includes('status'))).toBe(true);
  });
});

describe('branch and merge commands', () => {
  const BASE = 'refs/remotes/origin/main';
  const ready = {
    'rev-parse --git-dir': { out: '.git' },
    'rev-parse --verify --quiet HEAD': { out: SHA },
  };

  it('creates the branch from origin/<base> without tracking', async () => {
    const { provider, subs } = fakeProvider({
      ...ready,
      'rev-parse -q --verify refs/heads/rakit/demo/1': { code: 1 },
    });
    expect(await runGit(provider, 'id', { op: 'branch', name: 'rakit/demo/1', base: 'main' })).toEqual({
      op: 'branch',
      branch: 'rakit/demo/1',
      head: SHA,
    });
    expect(subs()).toContain(`checkout -b rakit/demo/1 --no-track ${BASE}`);
  });

  it('a dirty tree and a missing base are state errors', async () => {
    const dirty = fakeProvider({ ...ready, 'status --porcelain --untracked-files=no': { out: ' M a\n' } });
    const e1 = await runGit(dirty.provider, 'id', { op: 'branch', name: 'rakit/demo/1', base: 'main' }).catch((e) => e);
    expect(e1.code).toBe('dirty');

    const none = fakeProvider({
      ...ready,
      'rev-parse -q --verify refs/heads/rakit/demo/1': { code: 1 },
      [`rev-parse -q --verify ${BASE}`]: { code: 1 },
    });
    const e2 = await runGit(none.provider, 'id', { op: 'branch', name: 'rakit/demo/1', base: 'main' }).catch((e) => e);
    expect(e2).toBeInstanceOf(GitStateError);
    expect(e2.code).toBe('no-base');
  });

  it('a new branch with tracked edits starts where they were made if the base contains that commit, else dirty', async () => {
    const script = {
      ...ready,
      'rev-parse -q --verify refs/heads/rakit/demo/1': { code: 1 },
      'status --porcelain --untracked-files=no': { out: ' M a\n' },
    };
    const onBase = fakeProvider(script);
    expect(await runGit(onBase.provider, 'id', { op: 'branch', name: 'rakit/demo/1', base: 'main' })).toMatchObject({ op: 'branch' });
    expect(onBase.subs()).toContain(`merge-base --is-ancestor ${SHA} ${BASE}`);
    expect(onBase.subs()).toContain(`checkout -b rakit/demo/1 --no-track ${SHA}`);

    const elsewhere = fakeProvider({ ...script, [`merge-base --is-ancestor ${SHA} ${BASE}`]: { code: 1 } });
    const err = await runGit(elsewhere.provider, 'id', { op: 'branch', name: 'rakit/demo/1', base: 'main' }).catch((e) => e);
    expect(err.code).toBe('dirty');
    expect(elsewhere.subs().some((x) => x.startsWith('checkout'))).toBe(false);
  });

  it('untracked files neither block the branch nor get committed', async () => {
    const { provider, subs } = fakeProvider({
      ...ready,
      'status --porcelain': { out: '?? .rakit/requirements.json\n' },
      'rev-parse -q --verify refs/heads/rakit/demo/1': { code: 1 },
    });
    expect(await runGit(provider, 'id', { op: 'branch', name: 'rakit/demo/1', base: 'main' })).toMatchObject({ op: 'branch' });
    expect(subs()).toContain('status --porcelain --untracked-files=no');
    expect(subs().some((x) => x.startsWith('add') || x.startsWith('commit'))).toBe(false);
  });

  it('branch refuses while a merge is running', async () => {
    const { provider, subs } = fakeProvider({ ...ready, 'rev-parse -q --verify MERGE_HEAD': { out: SHA } });
    const err = await runGit(provider, 'id', { op: 'branch', name: 'rakit/demo/1', base: 'main' }).catch((e) => e);
    expect(err).toBeInstanceOf(GitStateError);
    expect(err.code).toBe('merging');
    expect(subs().some((x) => x.startsWith('checkout'))).toBe(false);
  });

  it('merge-continue and merge-abort need a merge', async () => {
    const { provider } = fakeProvider(ready);
    await expect(runGit(provider, 'id', { op: 'merge-continue', author: AUTHOR })).rejects.toThrow(GitRequestError);
    await expect(runGit(provider, 'id', { op: 'merge-abort' })).rejects.toThrow(GitRequestError);
  });

  it('merge-continue names at most five files with leftover markers', async () => {
    const out = Array.from({ length: 8 }, (_, i) => `f${i}.txt:1: leftover conflict marker`).join('\n');
    const { provider, subs } = fakeProvider({
      ...ready,
      'rev-parse -q --verify MERGE_HEAD': { out: SHA },
      'diff --cached --check': { code: 2, out },
    });
    const err = await runGit(provider, 'id', { op: 'merge-continue', author: AUTHOR }).catch((e) => e);
    expect(err.code).toBe('unresolved');
    expect(err.message).toBe('f0.txt, f1.txt, f2.txt, f3.txt, f4.txt');
    expect(subs().some((x) => x.startsWith('commit'))).toBe(false);
  });
});

describe('merge-continue staging', () => {
  const GREP = 'grep -lsE ^(<<<<<<<|>>>>>>>)( |$) -- a.txt';
  const merging = {
    'rev-parse --git-dir': { out: '.git' },
    'rev-parse -q --verify MERGE_HEAD': { out: SHA },
    'diff --name-only --diff-filter=U': { out: 'a.txt\n' },
    'rev-parse --verify --quiet HEAD': { out: SHA },
  };

  it('marker files are refused before anything is staged', async () => {
    const { provider, subs } = fakeProvider({ ...merging, [GREP]: { out: 'a.txt\n' } });
    const err = await runGit(provider, 'id', { op: 'merge-continue', author: AUTHOR }).catch((e) => e);
    expect(err).toBeInstanceOf(GitStateError);
    expect(err.code).toBe('unresolved');
    expect(err.message).toBe('a.txt');
    expect(subs().some((x) => x.startsWith('add') || x === ENSURE)).toBe(false);
  });

  it('stages through the exclude list, never a bare add', async () => {
    const { provider, subs } = fakeProvider({
      ...merging,
      [GREP]: { code: 1 },
      'diff --cached --quiet': { code: 1 },
    });
    await runGit(provider, 'id', { op: 'merge-continue', author: AUTHOR });
    const s = subs();
    expect(s.indexOf(ENSURE)).toBeGreaterThan(-1);
    expect(s.indexOf(ENSURE)).toBeLessThan(s.indexOf('add -A'));
    expect(s.indexOf('add -A')).toBeLessThan(s.indexOf('diff --cached --check'));
    const check = (provider.exec.mock.calls as any[]).find((c) => c[1].includes('--check'))!;
    expect(check[2].env).toEqual({ LC_ALL: 'C' });
  });
});

describe('gitLock', () => {
  const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('runs calls for one id one after the other, also after a rejection', async () => {
    const log: string[] = [];
    const first = gitLock('a', async () => {
      log.push('1 start');
      await tick(20);
      log.push('1 end');
      throw new Error('boom');
    });
    const second = gitLock('a', async () => {
      log.push('2 start');
      await tick(5);
      log.push('2 end');
    });
    await expect(first).rejects.toThrow('boom');
    await second;
    expect(log).toEqual(['1 start', '1 end', '2 start', '2 end']);
  });

  it('lets different ids overlap', async () => {
    const log: string[] = [];
    const run = (id: string) =>
      gitLock(id, async () => {
        log.push(`${id} start`);
        await tick(20);
        log.push(`${id} end`);
      });
    await Promise.all([run('x'), run('y')]);
    expect(log.slice(0, 2)).toEqual(['x start', 'y start']);
  });

  it('waiting longer than waitMs is busy, and the lock still frees up', async () => {
    const holder = gitLock('b', () => tick(50));
    const err = await gitLock('b', async () => 'late', 10).catch((e) => e);
    expect(err).toBeInstanceOf(GitStateError);
    expect(err.code).toBe('busy');
    await holder;
    expect(await gitLock('b', async () => 'ok')).toBe('ok');
  });
});
