import { describe, expect, it, vi } from 'vitest';
import { GitRequestError, parseGitRequest, runGit } from '../src/git-ops.js';

const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const AUTHOR = { name: 'Ana', email: 'ana@x' };
const PREFIX = ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.directory=/home/project'];

type Reply = { code?: number; out?: string };

/** Records argv; `script` maps a git subcommand line (argv after the prefix, -c pairs dropped) to its reply. */
function fakeProvider(script: Record<string, Reply | Reply[]>) {
  const calls: string[][] = [];
  const exec = vi.fn(async (_id: string, argv: string[]) => {
    calls.push(argv);
    const key = argv[0] === 'git' ? sub(argv) : argv.join(' ');
    const entry = script[key];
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

  it('accepts a valid log and show', () => {
    expect(parseGitRequest({ op: 'log', limit: 100 })).toEqual({ op: 'log', limit: 100 });
    expect(parseGitRequest({ op: 'show', sha: SHA.toUpperCase() })).toEqual({ op: 'show', sha: SHA });
  });
});

describe('runGit', () => {
  it('reports an uninitialised workspace', async () => {
    const { provider } = fakeProvider({ 'rev-parse --git-dir': { code: 128 } });
    expect(await runGit(provider, 'id', { op: 'status' })).toEqual({
      op: 'status',
      initialized: false,
      head: null,
      dirty: false,
    });
    expect(await runGit(provider, 'id', { op: 'log' })).toEqual({ op: 'log', commits: [] });
  });

  it('reports head and dirtiness', async () => {
    const { provider } = fakeProvider({
      'rev-parse --git-dir': { out: '.git\n' },
      'rev-parse --verify --quiet HEAD': { out: SHA + '\n' },
      'status --porcelain': { out: ' M a.ts\n' },
    });
    expect(await runGit(provider, 'id', { op: 'status' })).toEqual({
      op: 'status',
      initialized: true,
      head: SHA,
      dirty: true,
    });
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
    expect(s.slice(0, 2)).toEqual(['init -b main', 'sh -c mkdir -p .git/info && cat >> .git/info/exclude']);
    expect(s.indexOf('init -b main')).toBeLessThan(s.indexOf('add -A'));

    const withAuthor = calls.filter((a) => a.includes('user.name=Ana'));
    expect(withAuthor).toHaveLength(1);
    expect(withAuthor[0]).toContain('user.email=ana@x');
    expect(withAuthor[0]).toContain('commit');
  });

  it.each([
    ['init', { 'init -b main': { code: 1 } }],
    ['the exclude append', { 'sh -c mkdir -p .git/info && cat >> .git/info/exclude': { code: 1 } }],
  ])('a failing %s rejects before add or commit', async (_n, extra) => {
    const { provider, subs } = fakeProvider({ 'rev-parse --git-dir': { code: 128 }, ...extra });
    await expect(runGit(provider, 'id', { op: 'commit', message: 'm', author: AUTHOR })).rejects.toThrow(/git init failed/);
    expect(subs().some((x) => x.startsWith('add') || x.startsWith('commit'))).toBe(false);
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
      'Otomatis sebelum mengembalikan versi',
      'Kembali ke versi aaaaaaa',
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
        out: `${SHA}\x1ffirst\x1fAna\x1f2026-12-22T10:00:00+07:00\n${SHA2}\x1fsecond\x1fBo\x1f2026-12-21T09:00:00Z\n`,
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
