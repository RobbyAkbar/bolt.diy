import { describe, expect, it, vi } from 'vitest';
import { GitRequestError } from '../src/git-ops.js';
import { parseTemplateInit, runTemplateInit, type TemplateInitRequest, type TemplateStep } from '../src/template-init.js';

const SHA = 'a'.repeat(40);
const HEAD = 'c'.repeat(40);
const URL_ = 'https://git.example.com/g/r.git';
const CREDENTIAL = 'b2F1dGgyOnRvaw==';
const HEADER = `Authorization: Basic ${CREDENTIAL}`;
const P = '/home/project';
const C = '/tmp/template/clone';
const PROBE = 'S: probe';
const OCCUPIED = `S: find ${P} -mindepth 1 ! -path ${P}/.rakit ! -path ${P}/.rakit/requirements.json -print -quit`;
const EMPTY = [
  `S: find ${P} -mindepth 1 -maxdepth 1 ! -name .rakit -exec rm -rf -- {} +`,
  `S: find ${P}/.rakit -mindepth 1 -maxdepth 1 ! -name requirements.json -exec rm -rf -- {} +`,
];
const FETCH = `H: -C ${C} fetch --depth 1 --no-tags ${URL_} ${SHA}`;
const COMMIT = 'S: commit -m';

const common = { slug: 'tpl', author: { name: 'Ana', email: 'ana@x' }, variableFiles: [], values: {}, setup: [], requires: [] };
const sourced: TemplateInitRequest = {
  ...common, sha: SHA, source: { remote: { url: URL_, authHeader: HEADER }, subdir: '' }, generator: null,
};
const generated: TemplateInitRequest = { ...common, sha: 'builtin-1', source: null, generator: ['gen', '-n', 'A B; $(x)'] };

type Reply = { code?: number; out?: string; hang?: boolean };
type Call = { side: 'S' | 'H'; argv: string[]; opts: any; key: string };

/** `S: …` / `H: …`; the `-c key=value` options of git are left out. */
function keyOf(side: 'S' | 'H', argv: string[]) {
  if (argv[0] === 'sh' && argv[2].includes('command -v')) {
    return `${side}: probe`;
  }

  let from = argv[0] === 'git' ? 1 : 0;

  while (from && argv[from] === '-c') {
    from += 2;
  }

  return `${side}: ${argv.slice(from).join(' ')}`;
}

/** A provider for the good case; `script` overrides the reply of a key. */
function fake(script: Record<string, Reply> = {}) {
  const calls: Call[] = [];
  const steps: TemplateStep[] = [];
  let killed!: (code: number) => void;
  const hanging = new Promise<number>((r) => (killed = r));
  const kill = vi.fn(async () => killed(137));
  const remove = vi.fn(async () => undefined);
  const good: Record<string, Reply> = {
    [PROBE]: { out: 'node\npython3\n' },
    [`S: test -e ${P}/.git`]: { code: 1 },
    [`H: -C ${C} rev-parse HEAD`]: { out: SHA },
    [`H: realpath -e -z ${C}`]: { out: `${C}\0` },
    'S: rev-parse -q --verify MERGE_HEAD': { code: 1 },
    'S: rev-parse --git-dir': { code: 128 },
    'S: diff --cached --quiet': { code: 1 },
    'S: rev-parse --verify --quiet HEAD': { out: HEAD },
  };
  const run = async (side: 'S' | 'H', argv: string[], opts: any) => {
    const key = keyOf(side, argv);
    calls.push({ side, argv, opts, key });

    const reply = script[key] ?? good[key] ?? {};

    return {
      write: vi.fn(),
      end: vi.fn(),
      onData: (cb: (c: Uint8Array) => void) => cb(new TextEncoder().encode(reply.out ?? '')),
      exit: reply.hang ? hanging : Promise.resolve(reply.code ?? 0),
      resize: vi.fn(),
      kill,
    };
  };
  const provider = {
    exec: vi.fn((_id: string, argv: string[], opts: any) => run('S', argv, opts)),
    helper: vi.fn(async () => ({ exec: (argv: string[], opts: any) => run('H', argv, opts), remove })),
  };
  const init = (request: TemplateInitRequest, opts = {}) =>
    runTemplateInit(provider, 'id', request, { onStep: (s) => steps.push(s), ...opts });

  return { provider, calls, steps, kill, remove, init, keys: () => calls.map((c) => c.key) };
}

const failure = (run: Promise<unknown>) => run.then(() => expect.unreachable('must fail'), (error) => error);

describe('parseTemplateInit', () => {
  it.each([
    ['neither source nor generator', { ...sourced, source: null }],
    ['both', { ...sourced, generator: ['x'] }],
    ['a short sha', { ...sourced, sha: 'a'.repeat(39) }],
    ['a built-in sha for a source', { ...sourced, sha: 'builtin-1' }],
    ['an upper-case slug', { ...sourced, slug: 'A' }],
    ['a control character in argv', { ...generated, generator: ['a\nb'] }],
    ['65 argv items', { ...generated, generator: Array(65).fill('x') }],
    ['an empty argv', { ...generated, generator: [] }],
    ['an unknown toolchain', { ...generated, requires: ['rust'] }],
    ['a file outside', { ...sourced, variableFiles: ['../x'] }],
    ['an absolute file', { ...sourced, variableFiles: ['/x'] }],
    ['201 files', { ...sourced, variableFiles: Array(201).fill('x') }],
    ['a url with credentials', { ...sourced, source: { remote: { url: 'https://u:p@h/x', authHeader: HEADER }, subdir: '' } }],
    ['a subdir outside', { ...sourced, source: { ...sourced.source, subdir: 'a/../..' } }],
    ['a bad key', { ...sourced, values: { app: 'x' } }],
    ['a long value', { ...sourced, values: { APP: 'x'.repeat(201) } }],
    ['21 values', { ...sourced, values: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`K${i}`, ''])) }],
    ['11 setup commands', { ...sourced, setup: Array(11).fill('x') }],
    ['a long setup command', { ...sourced, setup: ['x'.repeat(501)] }],
    ['no author', { ...sourced, author: null }],
    ['a replace that is no boolean', { ...sourced, replace: 'yes' }],
    ['no body', null],
  ])('refuses %s', (_name, body) => {
    expect(() => parseTemplateInit(body)).toThrow(GitRequestError);
  });

  it('returns exactly the known fields', () => {
    expect(parseTemplateInit({ ...sourced, extra: 1, replace: true })).toEqual({ ...sourced, replace: true });
    expect(parseTemplateInit({ ...generated, replace: false })).toEqual(generated);
  });
});

describe('runTemplateInit check', () => {
  it('names exactly the missing toolchains and runs nothing after the probe', async () => {
    const f = fake();
    expect(await failure(f.init({ ...generated, requires: ['node', 'python', 'dotnet', 'java'] }))).toMatchObject({
      code: 'missing-toolchain',
      message: 'Template ini butuh toolchain yang tidak ada di image sandbox: dotnet, java. Hubungi admin RakIT.',
    });
    expect(f.keys()).toEqual([PROBE]);
  });

  it.each([
    ['an occupied folder', {}, { [OCCUPIED]: { out: `${P}/x` } }, 'not-empty'],
    ['a repository', {}, { [`S: test -e ${P}/.git`]: { code: 0 } }, 'not-empty'],
    ['a repository, with replace', { replace: true as const }, { [`S: test -e ${P}/.git`]: { code: 0 } }, 'has-repo'],
    ['an unreadable answer about .git', { replace: true as const }, { [`S: test -e ${P}/.git`]: { code: 2 } }, 'failed'],
    ['a find that fails', {}, { [OCCUPIED]: { code: 1 } }, 'failed'],
  ])('refuses %s and deletes nothing', async (_name, extra, script, code) => {
    const f = fake(script);
    expect(await failure(f.init({ ...sourced, ...extra }))).toMatchObject({ code });
    expect(f.calls.some((c) => c.argv.includes('rm'))).toBe(false);
    expect(f.provider.helper).not.toHaveBeenCalled();
  });

  it('replace that leaves files behind → not-empty, nothing fetched', async () => {
    const f = fake({ [OCCUPIED]: { out: `${P}/x` } });
    expect(await failure(f.init({ ...sourced, replace: true }))).toMatchObject({ code: 'not-empty' });
    expect(f.provider.helper).not.toHaveBeenCalled();
  });
});

describe('runTemplateInit from a source', () => {
  it('fetches, commits, then sets up; the token is in the env of the fetch only', async () => {
    const f = fake();
    expect(await f.init({ ...sourced, variableFiles: ['a'], values: { APP: 'x' }, setup: ['one', 'two'] })).toEqual({ head: HEAD });
    expect(f.steps).toEqual(['check', 'fetch', 'commit', 'setup']);

    const keys = f.keys();
    const commit = keys.findIndex((k) => k.startsWith(COMMIT));
    expect(keys[commit]).toBe(`${COMMIT} Dari template tpl@${SHA}`);
    expect(keys.indexOf(FETCH)).toBeLessThan(commit);
    expect(keys.indexOf('S: bash -lc one')).toBeGreaterThan(commit);
    expect(keys.at(-1)).toBe('S: bash -lc two');
    expect(keys.some((k) => EMPTY.includes(k))).toBe(false);
    expect(f.remove).toHaveBeenCalledTimes(1);

    for (const c of f.calls) {
      const env = JSON.stringify(c.opts?.env ?? {});
      expect(c.argv.join(' ')).not.toContain(CREDENTIAL);
      expect(env.includes(CREDENTIAL) || env.includes('GIT_CONFIG_VALUE_0')).toBe(c.key === FETCH);
      expect(c.opts.cwd).toBe(c.side === 'H' ? '/' : P);
    }

    expect(f.calls.find((c) => c.key === FETCH)!.opts.env.GIT_CONFIG_VALUE_0).toBe(HEADER);
  });

  it('a failed setup keeps the project and stops at the failing command', async () => {
    const f = fake({ 'S: bash -lc one': { code: 1, out: 'boom' } });
    expect(await f.init({ ...sourced, setup: ['one', 'two'] })).toEqual({ head: HEAD, setupFailed: { command: 'one', tail: 'boom' } });
    expect(f.keys().some((k) => EMPTY.includes(k) || k === 'S: bash -lc two')).toBe(false);
  });

  it('a setup that hits the deadline is a failed setup: killed, the rest not run, the project kept', async () => {
    const f = fake({ 'S: bash -lc one': { hang: true, out: 'waiting' } });
    expect(await f.init({ ...sourced, setup: ['one', 'two'] }, { deadlineMs: 300 })).toEqual({
      head: HEAD, setupFailed: { command: 'one', tail: 'waiting' },
    });
    expect(f.kill).toHaveBeenCalledTimes(1);
    expect(f.keys().at(-1)).toBe('S: bash -lc one');
  });

  it('a deadline before the commit is still a timeout that empties the folder', async () => {
    const f = fake({ [FETCH]: { hang: true } });
    expect(await failure(f.init({ ...sourced, setup: ['one'] }, { deadlineMs: 300 }))).toMatchObject({ code: 'timeout' });
    expect(f.keys().slice(-3)).toEqual([FETCH, ...EMPTY]);
  });

  it.each([
    ['The requested URL returned error: HTTP 401', 'auth'],
    ['Could not resolve host: git.example.com', 'unreachable'],
    [`fatal: remote error: upload-pack: not our ref ${SHA}`, 'no-sha'],
    ['error: Server does not allow request for unadvertised object', 'no-sha'],
    ['something else', 'failed'],
  ])('a fetch failing with %j → %s, without the token', async (out, code) => {
    const f = fake({ [FETCH]: { code: 128, out: `${out} ${HEADER} oauth2:tok` } });
    const error = await failure(f.init(sourced));
    expect(error).toMatchObject({ code });
    expect(`${error.message} ${error.detail} ${error.stack}`).not.toMatch(/b2F1dGgyOnRvaw|oauth2:tok/);
    expect(f.remove).toHaveBeenCalledTimes(1);
    expect(f.keys().slice(-2)).toEqual(EMPTY);
  });

  it('another commit than the pinned one is never copied', async () => {
    const f = fake({ [`H: -C ${C} rev-parse HEAD`]: { out: HEAD } });
    expect(await failure(f.init(sourced))).toMatchObject({ code: 'failed' });
    expect(f.keys().some((k) => k.startsWith('H: cp'))).toBe(false);
  });

  it('nothing to commit → empty', async () => {
    const f = fake({ 'S: diff --cached --quiet': { code: 0 } });
    expect(await failure(f.init(sourced))).toMatchObject({
      code: 'empty', message: 'Template tidak menghasilkan berkas apa pun.',
    });
    expect(f.keys().slice(-2)).toEqual(EMPTY);
  });
});

describe('runTemplateInit from a generator', () => {
  const GEN = `S: ${generated.generator!.join(' ')}`;

  it('hands the argv over unchanged, then sets up, then commits; no helper', async () => {
    const f = fake();
    expect(await f.init({ ...generated, setup: ['one'] })).toEqual({ head: HEAD });
    expect(f.steps).toEqual(['check', 'generate', 'setup', 'commit']);
    expect(f.calls.find((c) => c.key === GEN)!.argv).toEqual(['gen', '-n', 'A B; $(x)']);

    const keys = f.keys();
    expect(keys.slice(keys.indexOf(GEN)).slice(0, 3)).toEqual([GEN, `S: rm -rf -- ${P}/.git`, 'S: bash -lc one']);
    expect(keys.indexOf('S: bash -lc one')).toBeLessThan(keys.findIndex((k) => k.startsWith(COMMIT)));
    expect(f.provider.helper).not.toHaveBeenCalled();
  });

  it('exit 1 → generator-failed with the tail, and the folder is emptied', async () => {
    const f = fake({ [GEN]: { code: 1, out: 'no such template' } });
    expect(await failure(f.init(generated))).toMatchObject({
      code: 'generator-failed', message: 'Generator template gagal.', detail: 'no such template',
    });
    expect(f.keys().slice(-3)).toEqual([GEN, ...EMPTY]);
  });

  it('a failed setup → setup-failed, and the folder is emptied without a commit', async () => {
    const f = fake({ 'S: bash -lc one': { code: 1, out: 'boom' } });
    expect(await failure(f.init({ ...generated, setup: ['one', 'two'] }))).toMatchObject({
      code: 'setup-failed', message: 'Penyiapan template gagal: one', detail: 'boom',
    });
    expect(f.keys().slice(-3)).toEqual(['S: bash -lc one', ...EMPTY]);
  });

  it('200 KiB of output is fine; only its end is kept', async () => {
    const out = `${'x'.repeat(200 * 1024)}THE END`;
    expect(await fake({ [GEN]: { out } }).init(generated)).toEqual({ head: HEAD });

    const error = await failure(fake({ [GEN]: { code: 1, out } }).init(generated));
    expect(error.detail).toHaveLength(2000);
    expect(error.detail).toMatch(/THE END$/);
  });

  it('one that never exits is killed at the deadline, and the folder is emptied after that', async () => {
    const f = fake({ [GEN]: { hang: true, out: 'waiting for input' } });
    expect(await failure(f.init(generated, { deadlineMs: 200 }))).toMatchObject({
      code: 'timeout', message: 'Penyiapan template melewati batas waktu.', detail: 'waiting for input',
    });
    expect(f.kill).toHaveBeenCalledTimes(1);
    expect(f.keys().slice(-3)).toEqual([GEN, ...EMPTY]);
  });

  it('a failing cleanup does not hide the reason', async () => {
    const f = fake({ [GEN]: { code: 1 }, [EMPTY[0]]: { code: 1 } });
    expect(await failure(f.init(generated))).toMatchObject({ code: 'generator-failed' });
    expect(f.keys().slice(-2)).toEqual(EMPTY);
  });
});

describe('runTemplateInit build daemons', () => {
  const NO_DAEMONS = { MSBUILDDISABLENODEREUSE: '1', DOTNET_CLI_USE_MSBUILD_SERVER: '0' };

  it('are off for the generator and setup commands, and for nothing else', async () => {
    const g = fake();
    await g.init({ ...generated, setup: ['dotnet restore'] });
    const s = fake();
    await s.init({ ...sourced, setup: ['dotnet restore'] });

    const withEnv = (calls: Call[]) => calls.filter((c) => 'MSBUILDDISABLENODEREUSE' in (c.opts.env ?? {}));
    const setup = 'S: bash -lc dotnet restore';
    expect(withEnv(g.calls).map((c) => c.key)).toEqual(['S: gen -n A B; $(x)', setup]);
    expect(withEnv(s.calls).map((c) => c.key)).toEqual([setup]);
    withEnv([...g.calls, ...s.calls]).forEach((c) => expect(c.opts.env).toEqual(NO_DAEMONS));
    expect(s.keys()).toContain(FETCH);
  });
});
