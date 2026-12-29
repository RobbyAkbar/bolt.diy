import { describe, expect, it, vi } from 'vitest';
import { GitRequestError, GitStateError, parseGitRequest } from '../src/git-ops.js';
import { GitRemoteError, runRemote, scrub } from '../src/git-remote.js';

const SHA = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const URL_ = 'https://git.example.com/g/r.git';
const HEADER = 'Authorization: Basic b2F1dGgyOnRvaw==';
const remote = { url: URL_, authHeader: HEADER };
const P = '/home/project';
const S_PREFIX = ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.directory=/home/project'];
const H_PREFIX = [
  'git', '-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', '-c', 'protocol.allow=never',
  '-c', 'protocol.file.allow=always', '-c', 'protocol.http.allow=always', '-c', 'protocol.https.allow=always',
  '-c', 'gc.auto=0', '-c', 'safe.directory=*',
];
const H_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: '/tmp', GIT_TERMINAL_PROMPT: '0' };
const T_ENV = {
  ...H_ENV,
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'http.https://git.example.com/.extraHeader',
  GIT_CONFIG_VALUE_0: HEADER,
  GIT_CONFIG_KEY_1: 'http.followRedirects',
  GIT_CONFIG_VALUE_1: 'false',
};

type Reply = { code?: number; out?: string };
type Call = { side: 'S' | 'H'; argv: string[]; opts: any; key: string };

const startsWith = (argv: string[], prefix: string[]) => prefix.every((p, i) => argv[i] === p);

/** `S: <argv after the S7a prefix>` or `H: <argv after the helper prefix>`; non-git argv as is. */
const keyOf = (side: 'S' | 'H', argv: string[]) => {
  const prefix = side === 'S' ? S_PREFIX : H_PREFIX;
  return `${side}: ${(startsWith(argv, prefix) ? argv.slice(prefix.length) : argv).join(' ')}`;
};

function fake(script: Record<string, Reply | Reply[]> = {}) {
  const calls: Call[] = [];
  const remove = vi.fn(async () => undefined);
  const session = (reply: Reply) => ({
    write: vi.fn(),
    end: vi.fn(),
    onData: (cb: (c: Uint8Array) => void) => cb(new TextEncoder().encode(reply.out ?? '')),
    exit: Promise.resolve(reply.code ?? 0),
    resize: vi.fn(),
    kill: vi.fn(async () => undefined),
  });
  const run = (side: 'S' | 'H', argv: string[], opts: any) => {
    const key = keyOf(side, argv);
    calls.push({ side, argv, opts, key });
    const entry = script[key];
    return session((Array.isArray(entry) ? entry.shift() : entry) ?? {});
  };
  const provider = {
    exec: vi.fn(async (_id: string, argv: string[], opts: any) => run('S', argv, opts)),
    helper: vi.fn(async () => ({ exec: async (argv: string[], opts: any) => run('H', argv, opts), remove })),
  };

  return { provider, calls, remove, keys: () => calls.map((c) => c.key) };
}

const CLONE = `H: clone --no-checkout --no-tags --depth 50 --single-branch --branch main ${URL_} /tmp/relay/clone`;
const FETCH_T = `H: -C /tmp/relay/repo fetch --no-tags ${URL_} +refs/heads/main:refs/remotes/origin/main`;
const TRUTH_T = `H: -C /tmp/relay/repo fetch --no-tags ${URL_} +refs/heads/main:refs/truth/base`;
const PUSH_T = `H: -C /tmp/relay/repo push ${URL_} ${SHA}:refs/heads/rakit/demo/1`;
const SCAN = `H: gitleaks git --no-banner --redact --ignore-gitleaks-allow --exit-code 3 --report-format json --report-path /tmp/relay/leaks.json --log-opts=refs/truth/base..${SHA} /tmp/relay/repo`;
const REPORT = 'H: cat /tmp/relay/leaks.json';
const AHEAD = `H: -C /tmp/relay/repo rev-list --count refs/truth/base..${SHA}`;
const pushScript = (extra: Record<string, Reply | Reply[]> = {}) => ({
  'S: rev-parse -q --verify MERGE_HEAD': { code: 1 },
  'S: rev-parse HEAD': { out: SHA },
  'H: -C /tmp/relay/repo rev-parse FETCH_HEAD': { out: SHA },
  [AHEAD]: { out: '2\n' },
  ...extra,
});
const push = { op: 'push' as const, remote, base: 'main', branch: 'rakit/demo/1' };

/** The shared checks of the security design, for any recorded run. */
function checkInvariants(calls: Call[], tokenKeys: string[]) {
  for (const c of calls) {
    expect(c.argv.join(' ')).not.toContain(HEADER);
    expect(c.argv.join(' ')).not.toContain('b2F1dGgyOnRvaw==');
  }

  expect(calls.filter((c) => JSON.stringify(c.opts?.env ?? {}).includes('b2F1dGgyOnRvaw==')).map((c) => c.key)).toEqual(tokenKeys);

  for (const c of calls.filter((c) => c.side === 'H')) {
    if (c.argv[0] === 'git') {
      expect(c.argv.slice(0, H_PREFIX.length)).toEqual(H_PREFIX);
    }

    expect(c.opts.env).toEqual(tokenKeys.includes(c.key) ? T_ENV : H_ENV);
    expect(c.opts.cwd).not.toBe(P);
    expect(c.argv.some((a, i) => a === '-C' && c.argv[i + 1].startsWith(P))).toBe(false);

    if (c.argv.some((a) => a.includes(`${P}/.git`))) {
      // Git reads the sandbox's repository only as a fetch source; the clone's own `.git` is put in place by cp and mv.
      expect(c.key).toMatch(
        /fetch --no-tags --update-shallow file:\/\/\/home\/project\/\.git |bundle create \/home\/project\/\.git\/rakit-fetch\.bundle |^H: cp -a \/tmp\/relay\/dotgit \/home\/project\/\.git\.rakit-incoming$|^H: mv -T \/home\/project\/\.git\.rakit-incoming \/home\/project\/\.git$/,
      );
    }
  }

  for (const c of calls.filter((c) => c.side === 'S' && c.argv[0] === 'git')) {
    expect(c.argv.slice(0, S_PREFIX.length)).toEqual(S_PREFIX);
  }
}

describe('parseGitRequest for remote operations', () => {
  it.each([
    [{ op: 'clone', remote: { url: 'file:///x', authHeader: HEADER }, base: 'main' }],
    [{ op: 'clone', remote: { url: 'ssh://x', authHeader: HEADER }, base: 'main' }],
    [{ op: 'clone', remote: { url: 'https://u:p@h/x', authHeader: HEADER }, base: 'main' }],
    [{ op: 'clone', remote: { url: 'https://u@h/x', authHeader: HEADER }, base: 'main' }],
    [{ op: 'clone', remote: { url: 'https://h/x y', authHeader: HEADER }, base: 'main' }],
    [{ op: 'clone', remote: { url: 'https://h/x\ty', authHeader: HEADER }, base: 'main' }],
    [{ op: 'clone', remote: { url: `https://h/${'x'.repeat(2048)}`, authHeader: HEADER }, base: 'main' }],
    [{ op: 'fetch', remote: { url: URL_, authHeader: 'X: y' }, base: 'main' }],
    [{ op: 'fetch', remote: { url: URL_, authHeader: `${HEADER}\nX-Evil: 1` }, base: 'main' }],
    [{ op: 'fetch', remote: { url: URL_, authHeader: HEADER }, base: '-x' }],
    [{ op: 'fetch', remote: { url: URL_ }, base: 'main' }],
    [{ op: 'push', remote, base: 'main', branch: 'main' }],
    [{ op: 'push', remote, base: 'rakit/demo/1', branch: 'rakit/demo/1' }],
  ])('rejects %j', (body) => {
    expect(() => parseGitRequest(body)).toThrow(GitRequestError);
  });

  it('accepts the three operations', () => {
    expect(parseGitRequest({ op: 'clone', remote, base: 'main', extra: 1 })).toEqual({ op: 'clone', remote, base: 'main' });
    expect(parseGitRequest({ op: 'fetch', remote: { ...remote, x: 1 }, base: 'main' })).toEqual({ op: 'fetch', remote, base: 'main' });
    expect(parseGitRequest(push)).toEqual(push);
  });
});

describe('scrub', () => {
  it('removes the header, its value and its credential part', () => {
    const out = scrub(`fatal: ${HEADER} rejected; b2F1dGgyOnRvaw== again; Basic b2F1dGgyOnRvaw==; oauth2:tok`, remote);
    expect(out).not.toContain('b2F1dGgyOnRvaw==');
    expect(out).not.toContain(HEADER);
    expect(out).not.toContain(':tok');
    expect(out).toContain('fatal:');
  });
});

describe('runRemote clone', () => {
  const clone = { op: 'clone' as const, remote, base: 'main' };
  // The files first; `.git` last, by a rename inside the project volume.
  const COPY = [
    'H: mv /tmp/relay/clone/.git /tmp/relay/dotgit',
    `H: cp -a /tmp/relay/clone/. ${P}/`,
    `H: cp -a /tmp/relay/dotgit ${P}/.git.rakit-incoming`,
    `H: mv -T ${P}/.git.rakit-incoming ${P}/.git`,
  ];

  it('follows the procedure, the token only in the clone exec', async () => {
    const { provider, calls, keys, remove } = fake({ 'S: rev-parse HEAD': { out: SHA }, [`S: ls -A ${P}`]: { out: '.rakit' } });
    expect(await runRemote(provider, 'id', clone)).toEqual({ op: 'clone', head: SHA });
    expect(keys()).toEqual([`S: ls -A ${P}`, CLONE, 'H: -C /tmp/relay/clone checkout main', ...COPY, 'S: rev-parse HEAD']);
    checkInvariants(calls, [CLONE]);
    expect(provider.helper).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it.each([['.git'], ['x.txt'], ['.rakit\nx.txt']])('refuses a project with %j as not-empty', async (out) => {
    const { provider, keys, remove } = fake({ [`S: ls -A ${P}`]: { out } });
    await expect(runRemote(provider, 'id', clone)).rejects.toMatchObject({ code: 'not-empty' });
    expect(keys()).toEqual([`S: ls -A ${P}`]);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  const EMPTY = `H: find ${P} -mindepth 1 -maxdepth 1 ! -name .rakit -exec rm -rf -- {} +`;

  it('replace takes the code first, then empties the folder (all but .rakit) in the helper without the token, then copies', async () => {
    const { provider, calls, keys } = fake({ 'S: rev-parse HEAD': { out: SHA }, [`S: ls -A ${P}`]: { out: '.rakit' } });
    expect(await runRemote(provider, 'id', { ...clone, replace: true })).toEqual({ op: 'clone', head: SHA });
    expect(keys()).toEqual([
      CLONE,
      'H: -C /tmp/relay/clone checkout main',
      EMPTY,
      `S: ls -A ${P}`,
      ...COPY,
      'S: rev-parse HEAD',
    ]);
    checkInvariants(calls, [CLONE]);
  });

  it.each([
    [CLONE, 'auth', 'fatal: Authentication failed for x'],
    [CLONE, 'unreachable', 'Failed to connect to x'],
    [CLONE, 'no-base', "fatal: couldn't find remote ref main"],
  ])('replace deletes nothing when the clone fails (%s → %s)', async (key, code, out) => {
    const { provider, keys } = fake({ [key]: { code: 128, out } });
    await expect(runRemote(provider, 'id', { ...clone, replace: true })).rejects.toMatchObject({ code });
    expect(keys()).toEqual([CLONE]);
  });

  it('replace deletes nothing when the checkout fails; a folder it could not empty is still not-empty and gets no copy', async () => {
    const broken = fake({ 'H: -C /tmp/relay/clone checkout main': { code: 1, out: 'error' } });
    await expect(runRemote(broken.provider, 'id', { ...clone, replace: true })).rejects.toThrow();
    expect(broken.keys()).not.toContain(EMPTY);

    const stuck = fake({ [`S: ls -A ${P}`]: { out: 'x.txt' } });
    await expect(runRemote(stuck.provider, 'id', { ...clone, replace: true })).rejects.toMatchObject({ code: 'not-empty' });
    expect(stuck.keys().slice(-2)).toEqual([EMPTY, `S: ls -A ${P}`]);
  });

  it('replace is a boolean, kept only when true', () => {
    const body = { op: 'clone', remote, base: 'main' };
    expect(parseGitRequest({ ...body, replace: true })).toEqual({ ...body, replace: true });
    expect(parseGitRequest({ ...body, replace: false })).toEqual(body);
    expect(() => parseGitRequest({ ...body, replace: 'yes' })).toThrow(GitRequestError);
  });

  it.each([
    ['remote: HTTP Basic: Access denied\nfatal: Authentication failed for x', 'auth'],
    ["remote: You are not allowed\nfatal: unable to access 'http://h/r.git/': The requested URL returned error: 403", 'auth'],
    ["fatal: unable to access 'http://h/r.git/': The requested URL returned error: 401", 'auth'],
    ['fatal: Remote branch nope not found in upstream origin', 'no-base'],
    ["fatal: unable to access 'x': Could not resolve host: git.example.com", 'unreachable'],
    ["fatal: Remote branch main not found\nfatal: couldn't find remote ref main", 'no-base'],
    ["remote: The project you were looking for could not be found.\nfatal: repository 'https://h/g/r.git/' not found", 'auth'],
  ])('classifies %j as %s and removes the helper', async (out, code) => {
    const { provider, remove } = fake({ [CLONE]: { code: 128, out } });
    const error = await runRemote(provider, 'id', clone).catch((e) => e);
    expect(error).toBeInstanceOf(GitRemoteError);
    expect(error.code).toBe(code);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('the unreachable message names the egress allow list', async () => {
    const { provider } = fake({ [CLONE]: { code: 128, out: 'Failed to connect to x' } });
    await expect(runRemote(provider, 'id', clone)).rejects.toThrow(
      'The Git host is not reachable from the sandbox network. Check RAKIT_EGRESS_ALLOW.',
    );
  });

  it('any other failure is a plain error with the scrubbed first line', async () => {
    const { provider, remove } = fake({ [CLONE]: { code: 128, out: `fatal: odd ${HEADER}\nmore` } });
    const error = await runRemote(provider, 'id', clone).catch((e) => e);
    expect(error).not.toBeInstanceOf(GitRemoteError);
    expect(error.message).toContain('fatal: odd');
    expect(error.message).not.toContain('b2F1dGgyOnRvaw==');
    expect(error.message).not.toContain('more');
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('a thrown exec error is scrubbed too', async () => {
    const { provider, remove } = fake();
    provider.helper.mockResolvedValueOnce({
      exec: async () => {
        throw new Error(`exec failed: ${HEADER}`);
      },
      remove,
    });
    const error = await runRemote(provider, 'id', clone).catch((e) => e);
    expect(error.message).toContain('exec failed');
    expect(error.message).not.toContain('b2F1dGgyOnRvaw==');
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe('runRemote fetch', () => {
  const fetch = { op: 'fetch' as const, remote, base: 'main' };
  const OLD_KEY = 'S: rev-parse -q --verify refs/remotes/origin/main';
  const NEW_KEY = 'H: -C /tmp/relay/repo rev-parse --verify refs/remotes/origin/main';
  const FROM_PROJECT = `H: -C /tmp/relay/repo fetch --no-tags --update-shallow file://${P}/.git +refs/remotes/origin/*:refs/remotes/origin/*`;
  const SANDBOX_FETCH = 'S: fetch .git/rakit-fetch.bundle +refs/remotes/origin/main:refs/remotes/origin/main';

  it('moves origin/<base> through a bundle', async () => {
    const { provider, calls, keys } = fake({ [OLD_KEY]: { out: OLD }, [NEW_KEY]: { out: SHA } });
    expect(await runRemote(provider, 'id', fetch)).toEqual({ op: 'fetch', updated: true, baseHead: SHA });
    expect(keys()).toEqual([
      OLD_KEY,
      'H: init --bare /tmp/relay/repo',
      FROM_PROJECT,
      FETCH_T,
      NEW_KEY,
      'S: rm -f .git/rakit-fetch.bundle .git/rakit-fetch.bundle.lock',
      `H: -C /tmp/relay/repo bundle create ${P}/.git/rakit-fetch.bundle refs/remotes/origin/main ^${OLD}`,
      SANDBOX_FETCH,
      'S: rm -f .git/rakit-fetch.bundle',
    ]);
    checkInvariants(calls, [FETCH_T]);
  });

  it('without an old base it skips the project fetch and bundles everything', async () => {
    const { provider, calls, keys } = fake({ [OLD_KEY]: { code: 1 }, [NEW_KEY]: { out: SHA } });
    expect(await runRemote(provider, 'id', fetch)).toEqual({ op: 'fetch', updated: true, baseHead: SHA });
    expect(keys()).not.toContain(FROM_PROJECT);
    expect(keys()).toContain(`H: -C /tmp/relay/repo bundle create ${P}/.git/rakit-fetch.bundle refs/remotes/origin/main`);
    checkInvariants(calls, [FETCH_T]);
  });

  it('reports no update when the remote base did not move', async () => {
    const { provider, keys, remove } = fake({ [OLD_KEY]: { out: SHA }, [NEW_KEY]: { out: SHA } });
    expect(await runRemote(provider, 'id', fetch)).toEqual({ op: 'fetch', updated: false, baseHead: SHA });
    expect(keys().at(-1)).toBe(NEW_KEY);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('removes the bundle when the sandbox fetch fails', async () => {
    const { provider, keys } = fake({ [OLD_KEY]: { out: OLD }, [NEW_KEY]: { out: SHA }, [SANDBOX_FETCH]: { code: 1, out: 'bad' } });
    await expect(runRemote(provider, 'id', fetch)).rejects.toThrow(/fetch/);
    expect(keys().at(-1)).toBe('S: rm -f .git/rakit-fetch.bundle');
  });
});

describe('runRemote push', () => {
  it('follows the procedure, the token only in the remote fetch and the push', async () => {
    const { provider, calls, keys } = fake(pushScript());
    expect(await runRemote(provider, 'id', push)).toEqual({ op: 'push', head: SHA });
    expect(keys()).toEqual([
      'S: rev-parse -q --verify MERGE_HEAD',
      'S: -c core.fsmonitor=false status --porcelain',
      'S: rev-parse HEAD',
      'H: init --bare /tmp/relay/repo',
      `H: -C /tmp/relay/repo fetch --no-tags --update-shallow file://${P}/.git HEAD`,
      'H: -C /tmp/relay/repo rev-parse FETCH_HEAD',
      TRUTH_T,
      AHEAD,
      SCAN,
      PUSH_T,
    ]);
    checkInvariants(calls, [TRUTH_T, PUSH_T]);
    expect(PUSH_T).not.toMatch(/--force|\+/);
  });

  it('refuses a running merge and a dirty tree before the helper does anything', async () => {
    const merging = fake(pushScript({ 'S: rev-parse -q --verify MERGE_HEAD': { code: 0 } }));
    await expect(runRemote(merging.provider, 'id', push)).rejects.toMatchObject({ code: 'merging' });
    expect(merging.keys().some((k) => k.startsWith('H:'))).toBe(false);

    const dirty = fake(pushScript({ 'S: -c core.fsmonitor=false status --porcelain': { out: ' M a.txt' } }));
    const error = await runRemote(dirty.provider, 'id', push).catch((e) => e);
    expect(error).toBeInstanceOf(GitStateError);
    expect(error.code).toBe('dirty');
    expect(dirty.remove).toHaveBeenCalledTimes(1);
  });

  it('refuses when the relay did not get the head the sandbox reported', async () => {
    const { provider, keys } = fake(pushScript({ 'H: -C /tmp/relay/repo rev-parse FETCH_HEAD': { out: OLD } }));
    await expect(runRemote(provider, 'id', push)).rejects.toThrow();
    expect(keys()).not.toContain(TRUTH_T);
    expect(keys()).not.toContain(PUSH_T);
  });

  it('a branch with nothing the remote base lacks → nothing, and no scan or push', async () => {
    const { provider, keys } = fake(pushScript({ [AHEAD]: { out: '0\n' } }));
    await expect(runRemote(provider, 'id', push)).rejects.toMatchObject({ code: 'nothing' });
    expect(keys()).not.toContain(SCAN);
    expect(keys()).not.toContain(PUSH_T);
  });

  it('gitleaks exit 3 → secrets with the findings, and no push', async () => {
    const report = JSON.stringify([
      { RuleID: 'generic-api-key', File: 'a.env', Commit: 'abcdef0123456789', Secret: 'REDACTED' },
      { RuleID: 'gitlab-pat', File: 'b.ts', Commit: '0123456789abcdef', Secret: 'REDACTED' },
    ]);
    const { provider, keys, remove } = fake(pushScript({ [SCAN]: { code: 3 }, [REPORT]: { out: report } }));
    const error = await runRemote(provider, 'id', push).catch((e) => e);
    expect(error).toBeInstanceOf(GitRemoteError);
    expect(error.code).toBe('secrets');
    expect(error.findings).toEqual([
      { rule: 'generic-api-key', file: 'a.env', commit: 'abcdef0' },
      { rule: 'gitlab-pat', file: 'b.ts', commit: '0123456' },
    ]);
    expect(keys()).not.toContain(PUSH_T);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('keeps only the first 20 findings', async () => {
    const report = JSON.stringify(Array.from({ length: 25 }, (_, i) => ({ RuleID: `r${i}`, File: 'f', Commit: SHA })));
    const { provider } = fake(pushScript({ [SCAN]: { code: 3 }, [REPORT]: { out: report } }));
    expect((await runRemote(provider, 'id', push).catch((e) => e)).findings).toHaveLength(20);
  });

  it('gitleaks exit 1 → plain error, and no push', async () => {
    const { provider, keys } = fake(pushScript({ [SCAN]: { code: 1, out: 'boom' } }));
    const error = await runRemote(provider, 'id', push).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(GitRemoteError);
    expect(keys()).not.toContain(PUSH_T);
  });

  it('gitleaks missing from the image (exit 127) → no-scanner with words an admin can act on, and no push', async () => {
    const { provider, keys } = fake(pushScript({ [SCAN]: { code: 127, out: 'gitleaks: not found' } }));
    const error = await runRemote(provider, 'id', push).catch((e) => e);
    expect(error).toBeInstanceOf(GitRemoteError);
    expect(error).toMatchObject({ code: 'no-scanner', message: expect.stringContaining('sandbox image') });
    expect(keys()).not.toContain(PUSH_T);
  });

  // Base rakit/demo/1: `main` is no work branch, `rakit/demo/1` is the base itself.
  it.each([['main'], ['rakit/demo/1']])('runRemote itself refuses to push to %s', async (branch) => {
    const { provider, calls } = fake(pushScript());
    await expect(runRemote(provider, 'id', { ...push, base: 'rakit/demo/1', branch })).rejects.toThrow('branch is invalid');
    expect(calls).toEqual([]);
  });

  it('a rejected push is rejected', async () => {
    const { provider } = fake(
      pushScript({ [PUSH_T]: { code: 1, out: ` ! [rejected]        ${SHA} -> rakit/demo/1 (fetch first)\nerror: failed to push` } }),
    );
    await expect(runRemote(provider, 'id', push)).rejects.toMatchObject({ code: 'rejected' });
  });

  it('a missing base on the remote is no-base', async () => {
    const { provider, keys } = fake(pushScript({ [TRUTH_T]: { code: 128, out: "fatal: couldn't find remote ref main" } }));
    await expect(runRemote(provider, 'id', push)).rejects.toMatchObject({ code: 'no-base' });
    expect(keys()).not.toContain(PUSH_T);
  });
});
