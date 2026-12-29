import nodeHttp from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { Grant } from '../src/authorize.js';
import { CapacityError } from '../src/manager.js';
import type { SandboxOps } from '../src/sandbox-ops.js';
import { signToken } from '../src/preview.js';
import { createServer, isDockerNetwork } from '../src/server.js';

const HEX = '0123456789abcdef';
const SECRET = 'sec';
const INTERNAL = 'i'.repeat(32);
const ORIGIN = 'https://bolt.microo.dev';
const RAKIT_ORIGIN = 'https://rakit.microo.dev';
const W: Grant = { access: 'write', quotaOwner: 'u-robby', retain: true };
const R: Grant = { access: 'read', quotaOwner: null, retain: true };
const NONE: Grant = { access: 'none', quotaOwner: null, retain: true };
const UNAVAILABLE: Grant = { access: 'none', quotaOwner: null, retain: true, unavailable: true };
// "Only robby may write; vera may read" mirrors the old owner rule, so the ownership tests stay as they were.
const grantOf = async ({ subject }: { subject?: string }) => (subject === 'robby' ? W : subject === 'vera' ? R : NONE);

function fakeSession() {
  let onData: (c: Uint8Array) => void = () => undefined;
  let resolveExit!: (code: number) => void;

  return {
    write: vi.fn(),
    end: vi.fn(),
    onData: vi.fn((cb: (c: Uint8Array) => void) => (onData = cb)),
    emit: (text: string) => onData(new TextEncoder().encode(text)),
    emitBytes: (bytes: number[]) => onData(Uint8Array.from(bytes)),
    exit: new Promise<number>((r) => (resolveExit = r)),
    finish: (code: number) => resolveExit(code),
    resize: vi.fn(async () => undefined),
    kill: vi.fn(async () => undefined),
  };
}

describe('runtime server', () => {
  const files = new Map<string, Uint8Array>();
  let session: ReturnType<typeof fakeSession>;
  let base: string;
  let server: ReturnType<typeof createServer>;

  const authorize = vi.fn(grantOf as (q: any, need?: any) => Promise<Grant>);
  const manager = {
    openById: vi.fn(async (_owner: string, _id: string) => ({ id: 'sb1', workdir: '/home/project', fresh: false })),
    info: vi.fn((id: string) => (id === 'sb1' || id === HEX ? { id, owner: 'u', chatId: id, running: true } : undefined)),
    has: vi.fn((id: string) => id === 'sb1' || id === HEX),
    evicted: vi.fn((_id: string) => false),
    touch: vi.fn(),
    stopById: vi.fn(async () => undefined),
    assign: vi.fn(),
    settle: vi.fn(),
  };

  const ops: SandboxOps = {
    readFile: vi.fn(async (p: string) => {
      if (p.includes('..')) {
        throw new Error('Path must stay inside /home/project: ' + p);
      }

      const data = files.get(p);

      if (!data) {
        throw Object.assign(new Error('No such file or directory'), { code: 'ENOENT' });
      }

      return data;
    }),
    writeFile: vi.fn(async (p: string, d: Uint8Array) => void files.set(p, d)),
    mkdir: vi.fn(async () => undefined),
    rm: vi.fn(async () => undefined),
    readdir: vi.fn(async () => [{ name: 'a.ts', type: 'file' as const }]),
    watch: vi.fn(() => stopWatch),
    watchPorts: vi.fn((cb: (p: number, s: 'open' | 'close') => void) => {
      setTimeout(() => cb(5173, 'open'), 10);
      return () => undefined;
    }),
    runStatus: vi.fn(async () => undefined),
    watchRun: vi.fn(() => () => undefined),
  };

  const installSession = (code = 0) => ({ ...fakeSession(), exit: Promise.resolve(code) });
  const isInstall = (argv: string[]) => argv.join(' ').includes('/usr/local/bin/rakit-run');

  let target: nodeHttp.Server;
  let targetPort: number;
  const provider = {
    exec: vi.fn(async (_id: string, argv: string[]): Promise<any> => (isInstall(argv) ? installSession() : session)),
    connect: vi.fn(async () => net.connect(targetPort, '127.0.0.1')),
    helper: vi.fn(),
  };
  const stopWatch = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    authorize.mockImplementation(grantOf as any);
    files.clear();
    session = fakeSession();
    target = nodeHttp.createServer((req, res) => {
      if (req.url === '/page') {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        return res.end(`<!doctype html><html><HEAD><title>t</title></HEAD>${req.headers['accept-encoding']}</html>`);
      }

      const framing = new URL(req.url!, 'http://app').searchParams;

      for (const name of ['x-frame-options', 'content-security-policy']) {
        if (framing.has(name)) {
          res.setHeader(name, framing.get(name)!);
        }
      }

      res.setHeader('set-cookie', 'app=1; Domain=bolt.microo.dev; Path=/');
      res.end(
        `hello ${req.url} host=${req.headers.host} fwd=${req.headers['x-forwarded-host']} cookie=${req.headers.cookie ?? ''}`,
      );
    });
    new WebSocketServer({ server: target }).on('connection', (s) => s.on('message', (m) => s.send(`echo ${m}`)));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    targetPort = (target.address() as AddressInfo).port;
    server = createServer(
      manager as any,
      () => ops,
      provider as any,
      { maxBodyBytes: 1024, maxSocketsPerSandbox: 3 },
      {
        proxySecret: SECRET,
        internalSecret: INTERNAL,
        previewDomain: 'bolt.microo.dev',
        allowedOrigins: [ORIGIN, RAKIT_ORIGIN],
        authorize,
        recheckMs: 20,
      },
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    target.closeAllConnections();
    await new Promise((r) => server.close(r));
    await new Promise((r) => target.close(r));
  });

  const as = (user?: string): Record<string, string> => ({
    'x-runtime-proxy-secret': SECRET,
    origin: ORIGIN,
    ...(user ? { 'x-auth-user': user } : {}),
  });
  const http = (path: string, init: RequestInit & { user?: string } = {}) =>
    fetch(`http://${base}${path}`, { ...init, headers: as(init.user ?? 'robby') });

  describe('internal git channel', () => {
    const gitUrl = (id = HEX) => `http://${base}/runtime/internal/sandboxes/${id}/git`;
    const post = (headers: Record<string, string>, body: unknown = { op: 'status' }, id = HEX) =>
      fetch(gitUrl(id), { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const answerGit = () => {
      provider.exec.mockImplementationOnce(async () => ({ ...fakeSession(), onData: vi.fn(), exit: Promise.resolve(128) }));
    };

    it('answers with only the internal secret', async () => {
      answerGit();
      const res = await post({ 'x-rakit-internal': INTERNAL });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ op: 'status', initialized: false, head: null, dirty: false, branch: null, merging: false, conflicts: [] });
      expect(authorize).not.toHaveBeenCalled();
    });

    it.each([
      ['a wrong secret', { 'x-rakit-internal': 'x'.repeat(32) }],
      ['no secret', {}],
      ['only the proxy secret', { 'x-runtime-proxy-secret': SECRET }],
    ])('answers 404 with %s', async (_n, headers) => {
      const res = await post(headers);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Not found' });
      expect(provider.exec).not.toHaveBeenCalled();
    });

    it('answers 409 for a sandbox that is not running', async () => {
      expect((await post({ 'x-rakit-internal': INTERNAL }, { op: 'status' }, 'f'.repeat(16))).status).toBe(409);
    });

    it('a sandbox stopped for its user\'s other workspace answers 409 evicted on its own routes, after the access check', async () => {
      manager.evicted.mockReturnValue(true);

      try {
        const res = await http('/runtime/sandboxes/sb1/fs/dir?path=.');
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: 'Workspace stopped: its user opened another workspace', code: 'evicted' });
        expect(ops.readdir).not.toHaveBeenCalled();
      } finally {
        manager.evicted.mockReturnValue(false);
      }
    });

    it('a call that fails because its sandbox was just stopped for the other workspace is answered evicted, not 500', async () => {
      // Not yet marked at the access check, marked by the time the call fails.
      manager.evicted.mockReturnValueOnce(false).mockReturnValue(true);
      vi.mocked(ops.readdir).mockRejectedValueOnce(new Error('container is not running'));

      try {
        const res = await http('/runtime/sandboxes/sb1/fs/dir?path=.');
        expect(res.status).toBe(409);
        expect(((await res.json()) as { code: string }).code).toBe('evicted');
      } finally {
        manager.evicted.mockReturnValue(false);
      }
    });

    it('answers 409, not a server error, for a sandbox that exists but was stopped', async () => {
      manager.info.mockReturnValueOnce({ id: HEX, owner: 'u', chatId: HEX, running: false });

      const res = await post({ 'x-rakit-internal': INTERNAL });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Sandbox is not running' });
      expect(provider.exec).not.toHaveBeenCalled();
    });

    it('answers 409 with the code for a git state error', async () => {
      // The first command (MERGE_HEAD lookup) succeeds: a merge is running.
      provider.exec.mockImplementationOnce(async () => ({ ...fakeSession(), onData: vi.fn(), exit: Promise.resolve(0) }));
      const res = await post(
        { 'x-rakit-internal': INTERNAL },
        { op: 'commit', message: 'm', author: { name: 'A', email: 'a@b' } },
      );
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'Penggabungan belum selesai', code: 'merging' });
    });

    it('changes waits for an in-flight commit', async () => {
      let release!: (code: number) => void;
      const held = new Promise<number>((r) => (release = r));
      provider.exec
        // The commit's MERGE_HEAD lookup stays open; then the changes request finds no repository.
        .mockImplementationOnce(async () => ({ ...fakeSession(), onData: vi.fn(), exit: held }))
        .mockImplementationOnce(async () => ({ ...fakeSession(), onData: vi.fn(), exit: Promise.resolve(128) }));

      const commit = post({ 'x-rakit-internal': INTERNAL }, { op: 'commit', message: 'm', author: { name: 'A', email: 'a@b' } });
      await vi.waitFor(() => expect(provider.exec).toHaveBeenCalledTimes(1));

      const changes = post({ 'x-rakit-internal': INTERNAL }, { op: 'changes' });
      await vi.waitFor(() => expect(manager.touch).toHaveBeenCalledTimes(2));
      await new Promise((r) => setTimeout(r, 20));
      expect(provider.exec).toHaveBeenCalledTimes(1);

      release(0);
      expect((await commit).status).toBe(409);
      expect(await (await changes).json()).toEqual({ op: 'changes', files: [], truncated: false, stat: '', patch: '' });
    });

    it('a changes whose exec never exits is ended at 6 s, and the queued commit then runs', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      try {
        provider.exec
          .mockImplementationOnce(async () => ({ ...fakeSession(), onData: vi.fn() }))
          // The commit's MERGE_HEAD lookup succeeds: it is refused as merging, which shows it ran.
          .mockImplementationOnce(async () => ({ ...fakeSession(), onData: vi.fn(), exit: Promise.resolve(0) }));

        let status: number | undefined;

        const changes = post({ 'x-rakit-internal': INTERNAL }, { op: 'changes' }).then((r) => (status = r.status));
        await vi.waitFor(() => expect(provider.exec).toHaveBeenCalledTimes(1));

        const commit = post({ 'x-rakit-internal': INTERNAL }, { op: 'commit', message: 'm', author: { name: 'A', email: 'a@b' } });
        await vi.waitFor(() => expect(manager.touch).toHaveBeenCalledTimes(2));

        await vi.advanceTimersByTimeAsync(5_000);
        expect(status).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1_000);
        await changes;
        expect(status).toBe(500);
        expect(await (await commit).json()).toEqual({ error: 'Penggabungan belum selesai', code: 'merging' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('a changes that waits 3 s for the git lock is refused busy without running', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      let release!: (code: number) => void;

      try {
        const held = new Promise<number>((r) => (release = r));
        provider.exec.mockImplementationOnce(async () => ({ ...fakeSession(), onData: vi.fn(), exit: held }));

        const commit = post({ 'x-rakit-internal': INTERNAL }, { op: 'commit', message: 'm', author: { name: 'A', email: 'a@b' } });
        await vi.waitFor(() => expect(provider.exec).toHaveBeenCalledTimes(1));

        const changes = post({ 'x-rakit-internal': INTERNAL }, { op: 'changes' });
        await vi.waitFor(() => expect(manager.touch).toHaveBeenCalledTimes(2));
        await vi.advanceTimersByTimeAsync(3_000);

        const res = await changes;
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: 'Git sedang dipakai proses lain', code: 'busy' });
        expect(provider.exec).toHaveBeenCalledTimes(1);

        release(0);
        expect((await commit).status).toBe(409);
      } finally {
        vi.useRealTimers();
      }
    });

    it('answers 400 for a bad request', async () => {
      expect((await post({ 'x-rakit-internal': INTERNAL }, { op: 'nope' })).status).toBe(400);
    });

    describe('template init', () => {
      const call = (route: string, headers: Record<string, string>, body: unknown = {}, id = HEX) =>
        fetch(`http://${base}/runtime/internal/sandboxes/${id}/${route}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body),
        });
      const ok = { 'x-rakit-internal': INTERNAL };
      const request = {
        slug: 't', sha: 'builtin-1', author: { name: 'A', email: 'a@b' }, source: null, generator: ['true'],
        variableFiles: [], values: {}, setup: [], requires: [],
      };

      it.each(['template-init', 'template-status'])('answers 404 on %s without the secret', async (route) => {
        const res = await call(route, {}, request);
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'Not found' });
        expect(provider.exec).not.toHaveBeenCalled();
      });

      it('refuses a stopped sandbox and an invalid body', async () => {
        const stopped = await call('template-init', ok, request, 'f'.repeat(16));
        expect(stopped.status).toBe(409);
        expect(await stopped.json()).toEqual({ error: 'Sandbox is not running' });

        const invalid = await call('template-init', ok, { ...request, slug: '../x' });
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toEqual({ error: 'slug is invalid' });
      });

      it('starts a job and answers 202', async () => {
        let release!: (code: number) => void;
        const exit = new Promise<number>((r) => (release = r));
        provider.exec.mockImplementationOnce(async () => ({ ...fakeSession(), onData: vi.fn(), exit }));
        const res = await call('template-init', ok, request);
        expect(res.status).toBe(202);
        expect(await res.json()).toEqual({ job: { state: 'running', step: 'check' } });

        // Ended here: the job holds this sandbox's git lock, which the tests after this one need.
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        release(1);
        await vi.waitFor(async () => expect(await (await call('template-status', ok)).json()).toMatchObject({ job: { state: 'failed' } }));
        warn.mockRestore();
      });

      it('answers the status of a sandbox without a job, running or not', async () => {
        for (const id of [HEX.split('').reverse().join(''), 'f'.repeat(16)]) {
          const res = await call('template-status', ok, {}, id);
          expect(res.status).toBe(200);
          expect(await res.json()).toEqual({ job: null });
        }
      });
    });

    describe('remote operations', () => {
      const HEADER = 'Authorization: Basic b2F1dGgyOnRvaw==';
      const remote = { url: 'https://git.example.com/g/r.git', authHeader: HEADER };
      const SHA = 'a'.repeat(40);
      const reply = (code: number, out = '') => ({
        ...fakeSession(),
        onData: (cb: (c: Uint8Array) => void) => cb(new TextEncoder().encode(out)),
        exit: Promise.resolve(code),
      });
      const remove = vi.fn(async () => undefined);
      const helperExec = vi.fn(async (argv: string[]) => {
        const line = argv.join(' ');
        if (argv[0] === 'gitleaks') return reply(3);
        if (argv[0] === 'cat') return reply(0, JSON.stringify([{ RuleID: 'generic-api-key', File: '.env', Commit: SHA }]));
        return reply(0, line.includes('rev-parse') ? SHA : '');
      });

      beforeEach(() => provider.helper.mockResolvedValue({ exec: helperExec, remove }));

      it('answers 409 with the code for a clone into a project that is not empty, and logs the reason', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        provider.exec.mockImplementationOnce(async () => reply(0, 'x.txt'));
        const res = await post({ 'x-rakit-internal': INTERNAL }, { op: 'clone', remote, base: 'main' });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: 'not-empty' });
        expect(warn).toHaveBeenCalledWith('[git] clone refused: not-empty');
        warn.mockRestore();
        expect(remove).toHaveBeenCalledTimes(1);
      });

      it('answers 409 secrets with the findings and no token', async () => {
        // MERGE_HEAD lookup, status, HEAD.
        provider.exec
          .mockImplementationOnce(async () => reply(1))
          .mockImplementationOnce(async () => reply(0))
          .mockImplementationOnce(async () => reply(0, SHA));
        const res = await post(
          { 'x-rakit-internal': INTERNAL },
          { op: 'push', remote, base: 'main', branch: 'rakit/demo/1' },
        );
        const text = await res.text();
        expect(res.status).toBe(409);
        expect(JSON.parse(text)).toEqual({
          error: expect.any(String),
          code: 'secrets',
          findings: [{ rule: 'generic-api-key', file: '.env', commit: SHA.slice(0, 7) }],
        });
        expect(text).not.toContain('b2F1dGgyOnRvaw==');
        expect(helperExec.mock.calls.some(([argv]) => argv.includes('push'))).toBe(false);
      });

      it('answers 400 for a push to the base branch', async () => {
        const res = await post({ 'x-rakit-internal': INTERNAL }, { op: 'push', remote, base: 'main', branch: 'main' });
        expect(res.status).toBe(400);
        expect(provider.helper).not.toHaveBeenCalled();
      });
    });
  });

  it('answers 404 on deploy-config when no deploy daemon is configured', async () => {
    expect((await http('/runtime/deploy-config')).status).toBe(404);
  });

  it('serves health without auth', async () => {
    expect(await (await fetch(`http://${base}/runtime/health`)).text()).toBe('ok');
  });

  it('rejects requests without a user and hides other users sandboxes', async () => {
    expect((await fetch(`http://${base}/runtime/sandboxes/sb1/fs?path=a`, { headers: as() })).status).toBe(401);
    expect((await http('/runtime/sandboxes/sb1/fs?path=a', { user: 'erik' })).status).toBe(404);
  });

  it('opens a sandbox and maps capacity errors to 503', async () => {
    const ok = await open();
    expect(await ok.json()).toEqual({
      id: 'sb1',
      workdir: '/home/project',
      fresh: false,
      previewDomain: 'bolt.microo.dev',
    });
    expect(manager.openById).toHaveBeenCalledWith('u-robby', HEX);

    manager.openById.mockRejectedValueOnce(new CapacityError('All 3 sandboxes are busy. Try again in a few minutes.'));
    const busy = await open();
    expect(busy.status).toBe(503);
    expect(await busy.json()).toEqual({ error: 'All 3 sandboxes are busy. Try again in a few minutes.' });
  });

  it('refuses to open without a valid sandboxId, or for someone with no access', async () => {
    const post = (body: unknown, user?: string) =>
      http('/runtime/sandboxes', { method: 'POST', body: JSON.stringify(body), user });

    for (const body of [{}, { sandboxId: 'nope' }, { sandboxId: HEX.toUpperCase() }, { chatId: '1' }]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'sandboxId is required' });
    }

    expect((await post({ sandboxId: HEX }, 'erik')).status).toBe(404);
    expect(manager.openById).not.toHaveBeenCalled();
  });

  const open = () => http('/runtime/sandboxes', { method: 'POST', body: JSON.stringify({ sandboxId: HEX }) });

  it('opening a sandbox installs rakit-run', async () => {
    expect((await open()).status).toBe(200);

    const call = provider.exec.mock.calls.find(([, argv]) => isInstall(argv))!;
    expect(call[0]).toBe('sb1');
    const result = provider.exec.mock.results[provider.exec.mock.calls.indexOf(call)].value as Promise<
      ReturnType<typeof installSession>
    >;
    const written = Buffer.from((await result).write.mock.calls[0][0] as Uint8Array).toString('utf8');
    expect(written.startsWith('#!/usr/local/bin/node\n')).toBe(true);
  });

  it('opening an already running sandbox installs it again', async () => {
    await open();
    await open();

    expect(provider.exec.mock.calls.filter(([, argv]) => isInstall(argv))).toHaveLength(2);
  });

  it('a failed runner install does not fail the open', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    provider.exec.mockImplementationOnce(async () => installSession(1));

    expect((await open()).status).toBe(200);
    expect(error).toHaveBeenCalledWith('[runtime] runner install', 'sb1', expect.any(String));
    error.mockRestore();
  });

  it('round-trips files, maps ENOENT to 404 and escapes to 400', async () => {
    expect((await http('/runtime/sandboxes/sb1/fs?path=a.txt', { method: 'PUT', body: 'hello' })).status).toBe(204);
    expect(await (await http('/runtime/sandboxes/sb1/fs?path=a.txt')).text()).toBe('hello');
    expect(manager.touch).toHaveBeenCalledWith('sb1');

    const missing = await http('/runtime/sandboxes/sb1/fs?path=nope');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: 'ENOENT' });

    expect((await http('/runtime/sandboxes/sb1/fs?path=../../etc/passwd')).status).toBe(400);
  });

  it('lists directories, makes and removes paths', async () => {
    expect(await (await http('/runtime/sandboxes/sb1/fs/dir?path=.')).json()).toEqual([{ name: 'a.ts', type: 'file' }]);
    expect(
      (
        await http('/runtime/sandboxes/sb1/fs/mkdir', {
          method: 'POST',
          body: JSON.stringify({ path: 'x', recursive: true }),
        })
      ).status,
    ).toBe(204);
    expect(ops.mkdir).toHaveBeenCalledWith('x', true);
    expect(
      (
        await http('/runtime/sandboxes/sb1/fs/rm', {
          method: 'POST',
          body: JSON.stringify({ path: 'x', recursive: true }),
        })
      ).status,
    ).toBe(204);
    expect(ops.rm).toHaveBeenCalledWith('x', { recursive: true, force: false });
  });

  const ws = (path: string, user: string | undefined = 'robby') =>
    new WebSocket(`ws://${base}${path}`, { headers: as(user) });

  it('refuses cross-site writes and WebSockets (CSRF)', async () => {
    const post = (headers: Record<string, string>) =>
      fetch(`http://${base}/runtime/sandboxes`, {
        method: 'POST',
        headers: { 'x-runtime-proxy-secret': SECRET, 'x-auth-user': 'robby', ...headers },
        body: JSON.stringify({ sandboxId: HEX }),
      });

    expect((await post({ origin: 'https://evil.com' })).status).toBe(403);
    expect((await post({})).status).toBe(403);
    expect((await post({ origin: ORIGIN })).status).toBe(200);
    expect((await post({ origin: RAKIT_ORIGIN, 'x-auth-user': 'robby' })).status).toBe(200);
    // Same-origin GETs may omit Origin.
    expect(
      (
        await fetch(`http://${base}/runtime/sandboxes/sb1/fs/dir?path=.`, {
          headers: { 'x-runtime-proxy-secret': SECRET, 'x-auth-user': 'robby' },
        })
      ).status,
    ).toBe(200);

    const evil = new WebSocket(`ws://${base}/runtime/sandboxes/sb1/events`, {
      headers: { 'x-runtime-proxy-secret': SECRET, 'x-auth-user': 'robby', origin: 'https://evil.com' },
    });
    expect(await new Promise<number>((r) => evil.on('unexpected-response', (_req, res) => r(res.statusCode!)))).toBe(
      403,
    );
  });

  it('refuses WebSocket upgrades for other users', async () => {
    const socket = ws('/runtime/sandboxes/sb1/events', 'erik');
    const status = await new Promise<number>((r) =>
      socket.on('unexpected-response', (_req, res) => r(res.statusCode!)),
    );
    expect(status).toBe(404);
  });

  it('streams exec stdin/stdout, forwards resize, and ends with an exit frame', async () => {
    const socket = ws(`/runtime/sandboxes/sb1/exec?argv=${encodeURIComponent('["bash","-i"]')}&tty=1&cols=80&rows=24`);
    const frames: string[] = [];
    socket.on('message', (d) => frames.push(d.toString()));
    await new Promise((r) => socket.on('open', r));
    await vi.waitFor(() =>
      expect(provider.exec).toHaveBeenCalledWith('sb1', ['bash', '-i'], { tty: true, stdin: true, cols: 80, rows: 24 }),
    );

    socket.send('ls\n');
    socket.send('\u0000' + JSON.stringify({ type: 'resize', cols: 120, rows: 30 }));
    await vi.waitFor(() => expect(session.write).toHaveBeenCalledWith('ls\n'));
    await vi.waitFor(() => expect(session.resize).toHaveBeenCalledWith(120, 30));

    session.emit('a.ts\n');
    session.finish(0);
    const code = await new Promise<number>((r) => socket.on('close', r));

    expect(frames).toEqual(['a.ts\n', '\u0000{"type":"exit","code":0}']);
    expect(code).toBe(1000);
  });

  it('keeps a multibyte character split across output chunks intact', async () => {
    const socket = ws(`/runtime/sandboxes/sb1/exec?argv=${encodeURIComponent('["bash"]')}`);
    const frames: string[] = [];
    socket.on('message', (d) => frames.push(d.toString()));
    await new Promise((r) => socket.on('open', r));
    await vi.waitFor(() => expect(provider.exec).toHaveBeenCalled());

    // "é" is 0xc3 0xa9 in UTF-8.
    session.emitBytes([0x61, 0xc3]);
    session.emitBytes([0xa9, 0x0a]);
    session.finish(0);
    await new Promise((r) => socket.on('close', r));

    expect(frames.slice(0, -1).join('')).toBe('aé\n');
  });

  it('survives malformed control frames and failing resizes', async () => {
    session.resize.mockRejectedValue(new Error('exec gone'));
    const socket = ws(`/runtime/sandboxes/sb1/exec?argv=${encodeURIComponent('["bash"]')}`);
    await new Promise((r) => socket.on('open', r));
    await vi.waitFor(() => expect(provider.exec).toHaveBeenCalled());

    for (const frame of [
      '\u0000',
      '\u0000garbage',
      '\u0000null',
      '\u0000{"type":"resize","cols":"x"}',
      '\u0000{"type":"resize","cols":10,"rows":5}',
    ]) {
      socket.send(frame);
    }

    await vi.waitFor(() => expect(session.resize).toHaveBeenCalledWith(10, 5));
    expect(session.resize).toHaveBeenCalledTimes(1);
    expect(await (await fetch(`http://${base}/runtime/health`)).text()).toBe('ok');
    socket.close();
  });

  it('kills a process whose client left while it was starting', async () => {
    let release!: () => void;
    provider.exec.mockImplementationOnce(() => new Promise((r) => (release = () => r(session))));
    const socket = ws(`/runtime/sandboxes/sb1/exec?argv=${encodeURIComponent('["bash"]')}`);
    await new Promise((r) => socket.on('open', r));
    socket.close();
    await new Promise((r) => setTimeout(r, 50));
    release();

    await vi.waitFor(() => expect(session.kill).toHaveBeenCalled());
  });

  it('delivers input typed before the process was ready', async () => {
    let release!: () => void;
    provider.exec.mockImplementationOnce(() => new Promise((r) => (release = () => r(session))));
    const socket = ws(`/runtime/sandboxes/sb1/exec?argv=${encodeURIComponent('["bash"]')}`);
    await new Promise((r) => socket.on('open', r));
    socket.send('early\n');
    await new Promise((r) => setTimeout(r, 50));
    release();

    await vi.waitFor(() => expect(session.write).toHaveBeenCalledWith('early\n'));
    socket.close();
  });

  it('rejects oversized request bodies', async () => {
    const res = await http('/runtime/sandboxes/sb1/fs?path=big', { method: 'PUT', body: 'x'.repeat(2048) });

    expect(res.status).toBe(413);
    expect(ops.writeFile).not.toHaveBeenCalled();
  });

  it('maps files over the read limit to 413', async () => {
    vi.mocked(ops.readFile).mockRejectedValueOnce(Object.assign(new Error('too big'), { code: 'EFBIG' }));

    expect((await http('/runtime/sandboxes/sb1/fs?path=z')).status).toBe(413);
  });

  // Frames are collected from construction: the server may send before 'open' handlers run.
  const frameLog = new WeakMap<WebSocket, any[]>();
  const openEvents = () =>
    new Promise<WebSocket>((resolve, reject) => {
      const s = ws('/runtime/sandboxes/sb1/events');
      const frames: any[] = [];
      frameLog.set(s, frames);
      s.on('message', (d) => frames.push(JSON.parse(d.toString())));
      s.on('open', () => resolve(s));
      s.on('unexpected-response', (_req, res) => reject(res.statusCode));
    });

  const framesOf = (s: WebSocket) => frameLog.get(s)!;

  it('run status is pushed on change only', async () => {
    let emit!: (status: unknown) => void;
    vi.mocked(ops.watchRun).mockImplementationOnce((cb) => {
      emit = cb;
      return () => undefined;
    });
    const s = await openEvents();
    const frames = framesOf(s);

    emit({ config: 'ok', n: 1 });
    await vi.waitFor(() => expect(frames.filter((f) => f.type === 'run')).toHaveLength(1));
    expect(frames.find((f) => f.type === 'run')).toEqual({ type: 'run', status: { config: 'ok', n: 1 } });
    s.close();
  });

  it('a new subscriber gets the current run status at once', async () => {
    let emit!: (status: unknown) => void;
    vi.mocked(ops.watchRun).mockImplementationOnce((cb) => {
      emit = cb;
      return () => undefined;
    });
    const first = await openEvents();
    emit({ config: 'ok' });

    const second = await openEvents();
    const frames = framesOf(second);
    await vi.waitFor(() => expect(frames).toContainEqual({ type: 'run', status: { config: 'ok' } }));
    first.close();
    second.close();
  });

  it('no run message while the runner is missing (127)', async () => {
    const s = await openEvents();
    const frames = framesOf(s);
    await vi.waitFor(() => expect(frames.some((f) => f.type === 'port')).toBe(true));

    expect(frames.some((f) => f.type === 'run')).toBe(false);
    s.close();
  });

  it('a ping on the events socket touches the sandbox', async () => {
    const s = await openEvents();
    s.send(JSON.stringify({ type: 'ping' }));

    await vi.waitFor(() => expect(manager.touch).toHaveBeenCalledWith('sb1'));
    s.close();
  });

  it('a malformed events message is ignored', async () => {
    const s = await openEvents();
    s.send('not json');
    s.send(Buffer.from([0, 1, 2]), { binary: true });
    s.send(JSON.stringify({ type: 'ping' }));

    await vi.waitFor(() => expect(manager.touch).toHaveBeenCalledWith('sb1'));
    expect(s.readyState).toBe(s.OPEN);
    s.close();
  });

  it('allows 16 sockets per sandbox', async () => {
    const real = createServer(manager as any, () => ops, provider as any, undefined, {
      proxySecret: SECRET,
      internalSecret: INTERNAL,
      previewDomain: 'bolt.microo.dev',
      allowedOrigins: [ORIGIN],
      authorize,
    });
    await new Promise<void>((r) => real.listen(0, '127.0.0.1', r));
    const port = (real.address() as AddressInfo).port;
    const connect = () =>
      new Promise<WebSocket>((resolve, reject) => {
        const s = new WebSocket(`ws://127.0.0.1:${port}/runtime/sandboxes/sb1/events`, { headers: as('robby') });
        s.on('open', () => resolve(s));
        s.on('unexpected-response', (_req, res) => reject(res.statusCode));
      });
    const sockets: WebSocket[] = [];

    for (let i = 0; i < 16; i++) {
      sockets.push(await connect());
    }

    await expect(connect()).rejects.toBe(429);
    sockets.forEach((s) => s.close());
    real.closeAllConnections();
    await new Promise((r) => real.close(r));
  });

  it('shares one watcher per sandbox and caps sockets', async () => {
    const open = openEvents;
    const sockets = [await open(), await open(), await open()];

    expect(ops.watch).toHaveBeenCalledTimes(1);
    await expect(open()).rejects.toBe(429);

    sockets.forEach((s) => s.close());
    await vi.waitFor(() => expect(stopWatch).toHaveBeenCalledTimes(1));
  });

  it('kills the process when the client disconnects mid-run', async () => {
    const socket = ws(`/runtime/sandboxes/sb1/exec?argv=${encodeURIComponent('["sleep","100"]')}`);
    await new Promise((r) => socket.on('open', r));
    await vi.waitFor(() => expect(provider.exec).toHaveBeenCalled());
    socket.close();

    await vi.waitFor(() => expect(session.kill).toHaveBeenCalled());
  });

  it('pushes port events on the events socket', async () => {
    const socket = ws('/runtime/sandboxes/sb1/events');
    const msg = await new Promise<string>((r) => socket.on('message', (d) => r(d.toString())));
    socket.close();

    expect(JSON.parse(msg)).toEqual({ type: 'port', port: 5173, state: 'open' });
    expect(manager.touch).toHaveBeenCalledWith('sb1');
  });

  it('rejects requests that did not come through the proxy', async () => {
    const res = await fetch(`http://${base}/runtime/sandboxes/sb1/fs?path=a`, { headers: { 'x-auth-user': 'robby' } });

    expect(res.status).toBe(403);
  });

  it('only trusts Docker networks for the TLS ask hook', () => {
    expect(isDockerNetwork('172.20.0.5')).toBe(true);
    expect(isDockerNetwork('::ffff:172.18.0.3')).toBe(true);
    expect(isDockerNetwork('127.0.0.1')).toBe(false);
    expect(isDockerNetwork('10.0.0.4')).toBe(false);
  });

  it('answers the TLS ask hook only for existing preview hosts', async () => {
    const ask = (domain: string) => http(`/runtime/tls-ask?domain=${domain}`);

    // Certificates only for previews somebody actually opened (Let's Encrypt rate limits are per domain).
    expect((await ask(`p-${HEX}-5173.bolt.microo.dev`)).status).toBe(404);
    await http(`/runtime/sandboxes/${HEX}/preview-token?port=5173`);
    expect((await ask(`p-${HEX}-5173.bolt.microo.dev`)).status).toBe(200);
    expect((await ask(`p-${HEX}-5174.bolt.microo.dev`)).status).toBe(404);
    expect((await ask('evil.bolt.microo.dev')).status).toBe(404);
    expect((await ask(`p-${HEX}-5173.microo.dev`)).status).toBe(404);
    expect((await ask('p-ffffffffffffffff-5173.bolt.microo.dev')).status).toBe(404);
  });

  it('issues preview URLs only to the owner', async () => {
    const mine = await http(`/runtime/sandboxes/${HEX}/preview-token?port=5173`);
    expect((await mine.json()).url).toMatch(
      new RegExp(`^https://p-${HEX}-5173\\.bolt\\.microo\\.dev/__bolt_auth/[^/]+$`),
    );
    expect((await http(`/runtime/sandboxes/${HEX}/preview-token?port=5173`, { user: 'erik' })).status).toBe(404);
  });

  const EXEC = encodeURIComponent('["bash"]');
  const refused = (s: WebSocket) =>
    new Promise<number>((r) => s.on('unexpected-response', (_q, res) => r(res.statusCode!)));

  it('non-members get 404 on fs and exec', async () => {
    expect((await http(`/runtime/sandboxes/${HEX}/fs?path=a`, { user: 'erik' })).status).toBe(404);
    expect(await refused(ws(`/runtime/sandboxes/${HEX}/exec?argv=${EXEC}`, 'erik'))).toBe(404);
  });

  it('readers can read files and events but not write, exec, deploy, restore or stop', async () => {
    expect((await http(`/runtime/sandboxes/${HEX}/fs/dir?path=.`, { user: 'vera' })).status).toBe(200);

    for (const [method, path] of [
      ['PUT', '/fs?path=a'],
      ['POST', '/fs/mkdir'],
      ['POST', '/fs/rm'],
      ['POST', '/deploy'],
      ['DELETE', ''],
      ['POST', '/restored'],
    ] as const) {
      expect(
        (await http(`/runtime/sandboxes/${HEX}${path}`, { method, body: '{}', user: 'vera' })).status,
        `${method} ${path}`,
      ).toBe(403);
    }

    expect(ops.writeFile).not.toHaveBeenCalled();
    expect(manager.stopById).not.toHaveBeenCalled();
    expect(manager.settle).not.toHaveBeenCalled();
    expect(await refused(ws(`/runtime/sandboxes/${HEX}/exec?argv=${EXEC}`, 'vera'))).toBe(403);

    const events = ws(`/runtime/sandboxes/${HEX}/events`, 'vera');
    await new Promise((r) => events.on('open', r));
    events.close();
  });

  it('asks authorize with the need of each route', async () => {
    await http(`/runtime/sandboxes/${HEX}/fs/dir?path=.`);
    expect(authorize).toHaveBeenLastCalledWith({ subject: 'robby', sandboxId: HEX }, 'read');
    await http(`/runtime/sandboxes/${HEX}/fs/mkdir`, { method: 'POST', body: '{"path":"x"}' });
    expect(authorize).toHaveBeenLastCalledWith({ subject: 'robby', sandboxId: HEX }, 'write');
  });

  it('quota follows the lease holder', async () => {
    await http(`/runtime/sandboxes/${HEX}/fs/dir?path=.`);

    expect(manager.assign).toHaveBeenCalledWith(HEX, 'u-robby');
  });

  it('assigns the caller when the grant names no quota owner', async () => {
    authorize.mockResolvedValue({ access: 'write', quotaOwner: null, retain: true });
    await http(`/runtime/sandboxes/${HEX}/fs/dir?path=.`);

    expect(manager.assign).toHaveBeenCalledWith(HEX, 'robby');
  });

  it('opens a terminal on a fresh answer, not on one cached before a take-over', async () => {
    authorize.mockClear();

    const socket = ws(`/runtime/sandboxes/${HEX}/exec?argv=${EXEC}`);
    await new Promise((r) => socket.on('open', r));

    expect(authorize.mock.calls[0]).toEqual([{ subject: 'robby', sandboxId: HEX }, 'write', { fresh: true }]);
    socket.close();
  });

  it('closes an open exec socket within one interval after write access is lost', async () => {
    const socket = ws(`/runtime/sandboxes/${HEX}/exec?argv=${EXEC}`);
    await new Promise((r) => socket.on('open', r));
    authorize.mockResolvedValue(R);

    expect(await new Promise((r) => socket.on('close', (code) => r(code)))).toBe(1008);
    expect(authorize).toHaveBeenCalledWith({ subject: 'robby', sandboxId: HEX }, 'write', { fresh: true });
  });

  it('keeps an events socket open while read access holds, and closes it when revoked', async () => {
    const socket = ws(`/runtime/sandboxes/${HEX}/events`, 'vera');
    await new Promise((r) => socket.on('open', r));
    await new Promise((r) => setTimeout(r, 80));
    expect(socket.readyState).toBe(socket.OPEN);

    authorize.mockResolvedValue(NONE);
    expect(await new Promise((r) => socket.on('close', (code) => r(code)))).toBe(1008);
  });

  describe('app unavailable', () => {
    // Answers queued with mockResolvedValueOnce must not leak into the next test.
    afterEach(() => {
      authorize.mockReset();
      authorize.mockImplementation(grantOf as any);
    });

    const rechecks = () => authorize.mock.calls.filter((call) => (call as unknown[])[2]).length;

    const until = async (done: () => boolean) => {
      for (let waited = 0; !done() && waited < 2_000; waited += 5) {
        await new Promise((r) => setTimeout(r, 5));
      }
    };

    it('new HTTP requests answer 503, not 404', async () => {
      authorize.mockResolvedValue(UNAVAILABLE);

      expect((await http(`/runtime/sandboxes/${HEX}/fs/dir?path=.`)).status).toBe(503);

      const opened = await http('/runtime/sandboxes', {
        method: 'POST',
        body: JSON.stringify({ sandboxId: HEX }),
        headers: { ...as('robby'), 'content-type': 'application/json' },
      });
      expect(opened.status).toBe(503);
      expect(manager.openById).not.toHaveBeenCalled();
    });

    it('an open socket survives 4 failed rechecks, and a success resets the count', async () => {
      const socket = ws(`/runtime/sandboxes/${HEX}/events`, 'vera');
      await new Promise((r) => socket.on('open', r));

      for (let i = 0; i < 4; i++) {
        authorize.mockResolvedValueOnce(UNAVAILABLE);
      }

      authorize.mockResolvedValueOnce(R);

      for (let i = 0; i < 4; i++) {
        authorize.mockResolvedValueOnce(UNAVAILABLE);
      }

      await until(() => rechecks() >= 11);
      expect(socket.readyState).toBe(socket.OPEN);
      socket.close();
    });

    it('closes an open socket after 5 failed rechecks in a row', async () => {
      const socket = ws(`/runtime/sandboxes/${HEX}/exec?argv=${EXEC}`);
      await new Promise((r) => socket.on('open', r));
      authorize.mockResolvedValue(UNAVAILABLE);

      expect(await new Promise((r) => socket.on('close', (code) => r(code)))).toBe(1013);
      expect(rechecks()).toBe(6); // the check that opened the terminal is fresh too
    });

    it('an explicit denial still closes at the first recheck', async () => {
      const socket = ws(`/runtime/sandboxes/${HEX}/events`, 'vera');
      await new Promise((r) => socket.on('open', r));
      authorize.mockResolvedValue(NONE);

      expect(await new Promise((r) => socket.on('close', (code) => r(code)))).toBe(1008);
      expect(rechecks()).toBe(1);
    });
  });

  it('POST /restored marks the sandbox as restored', async () => {
    expect((await http(`/runtime/sandboxes/${HEX}/restored`, { method: 'POST' })).status).toBe(204);
    expect(manager.settle).toHaveBeenCalledWith(HEX);
  });

  it('stops a sandbox through stopById', async () => {
    expect((await http(`/runtime/sandboxes/${HEX}`, { method: 'DELETE' })).status).toBe(204);
    expect(manager.stopById).toHaveBeenCalledWith(HEX);
  });

  describe('preview host', () => {
    const host = `p-${HEX}-5173.bolt.microo.dev`;
    // fetch() ignores a custom Host header, so use node:http to reach the preview virtual host.
    const preview = (path: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: Headers; text: () => Promise<string> }>((resolve, reject) => {
        const [hostname, port] = base.split(':');
        const req = nodeHttp.request(
          { hostname, port: Number(port), path, headers: { host, 'x-runtime-proxy-secret': SECRET, ...headers } },
          (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () =>
              resolve({
                status: res.statusCode!,
                headers: new Headers(Object.entries(res.headers).map(([k, v]) => [k, String(v)] as [string, string])),
                text: async () => body,
              }),
            );
          },
        );
        req.on('error', reject);
        req.end();
      });
    const token = (claims: Partial<{ id: string; owner: string; port: number; exp: number }> = {}) =>
      signToken(SECRET, { id: HEX, owner: 'robby', port: 5173, exp: Date.now() + 60_000, ...claims });

    async function cookie() {
      // Preview.tsx appends paths to the preview base URL, so the token lives in the path, not the query.
      const res = await preview(`/__bolt_auth/${token()}/app?x=1`);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('/app?x=1');

      const set = res.headers.get('set-cookie')!;
      expect(set).toMatch(/bolt_preview=/);
      expect(set).toMatch(/HttpOnly/);
      expect(set).toMatch(/Secure/);
      expect(set).toMatch(/SameSite=Lax/);

      return set.split(';')[0];
    }

    const ONLY_RAKIT = `frame-ancestors 'self' ${ORIGIN} ${RAKIT_ORIGIN}`;

    it.each([
      ['both headers', 'DENY', "default-src 'none'; frame-ancestors 'none'; img-src *", `default-src 'none'; ${ONLY_RAKIT}; img-src *`],
      ['X-Frame-Options alone', 'SAMEORIGIN', undefined, ONLY_RAKIT],
      ['X-Frame-Options and an unrelated CSP', 'DENY', "default-src 'self'", `default-src 'self', ${ONLY_RAKIT}`],
      ['no framing rule', undefined, "default-src 'self'", "default-src 'self'"],
    ])('lets only the RakIT page and the app itself frame it: %s', async (_name, xfo, csp, expected) => {
      const query = new URLSearchParams({
        ...(xfo ? { 'x-frame-options': xfo } : {}),
        ...(csp ? { 'content-security-policy': csp } : {}),
      });
      const res = await preview(`/framed?${query}`, { cookie: await cookie() });

      expect(res.headers.get('x-frame-options')).toBeNull();
      expect(res.headers.get('content-security-policy')).toBe(expected);
    });

    it('trades a token for a cookie and proxies HTTP with CORP', async () => {
      const res = await preview('/x', { cookie: await cookie() });

      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain('hello /x');
      expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
      expect(res.headers.get('cross-origin-embedder-policy')).toBe('credentialless');
      // Vite and similar dev servers reject unknown Host headers.
      expect(body).toContain('host=localhost:5173');
      expect(body).toContain(`fwd=p-${HEX}-5173.bolt.microo.dev`);
      // The preview's bearer cookie is not handed to the sandboxed app.
      expect(body).not.toContain('bolt_preview');
      // Apps must not plant cookies on bolt.microo.dev.
      expect(res.headers.get('set-cookie')).toBe('app=1; Path=/');
      expect(provider.connect).toHaveBeenCalledWith(HEX, 5173);
      expect(manager.touch).toHaveBeenCalledWith(HEX);
    });

    const hmr = async () =>
      new WebSocket(`ws://${base}/hmr`, {
        headers: { host, cookie: await cookie(), 'x-runtime-proxy-secret': SECRET },
      });

    it('refuses a preview WebSocket with 404 when the host is not authorized', async () => {
      const c = await cookie();
      authorize.mockImplementation(async (q) => (q.host ? NONE : W));
      const socket = new WebSocket(`ws://${base}/hmr`, {
        headers: { host, cookie: c, 'x-runtime-proxy-secret': SECRET },
      });

      expect(await new Promise((r) => socket.on('unexpected-response', (_q, res) => r(res.statusCode)))).toBe(404);
    });

    it('closes an open preview WebSocket within one interval after access is revoked', async () => {
      const socket = await hmr();
      await new Promise((r) => socket.on('open', r));
      authorize.mockImplementation(async (q) => (q.host ? NONE : W));

      await new Promise((r) => socket.on('close', r));
      expect(authorize).toHaveBeenCalledWith({ subject: 'robby', host }, 'read', { fresh: true });
    });

    it('proxies WebSocket upgrades (HMR)', async () => {
      const socket = new WebSocket(`ws://${base}/hmr`, {
        headers: { host, cookie: await cookie(), 'x-runtime-proxy-secret': SECRET },
      });
      await new Promise((r) => socket.on('open', r));
      socket.send('ping');

      expect(await new Promise((r) => socket.on('message', (m) => r(m.toString())))).toBe('echo ping');
      socket.close();
    });

    it('refuses missing, expired or mismatched credentials without connecting', async () => {
      expect((await preview('/x')).status).toBe(401);
      expect((await preview(`/__bolt_auth/${token({ exp: Date.now() - 1 })}`)).status).toBe(401);
      expect((await preview(`/__bolt_auth/${token({ port: 3000 })}`)).status).toBe(401);
      expect((await preview('/x', { cookie: `bolt_preview=${token({ port: 3000 })}` })).status).toBe(401);
      expect(provider.connect).not.toHaveBeenCalled();
    });

    it('answers 404 to a valid token whose owner has no access to the host', async () => {
      expect((await preview(`/__bolt_auth/${token({ owner: 'erik' })}`)).status).toBe(404);
      expect(authorize).toHaveBeenCalledWith({ subject: 'erik', host }, 'read');
      expect(provider.connect).not.toHaveBeenCalled();
    });

    it('answers 404 once access is revoked, even with a valid cookie', async () => {
      const c = await cookie();
      authorize.mockImplementation(async (q) => (q.host ? NONE : W));

      expect((await preview('/x', { cookie: c })).status).toBe(404);
      expect(provider.connect).not.toHaveBeenCalled();
    });

    it('lets an expired link through when the browser already holds a valid cookie', async () => {
      const res = await preview(`/__bolt_auth/${token({ exp: Date.now() - 1 })}/about`, { cookie: await cookie() });

      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('/about');
    });

    it('reuses upstream connections between requests', async () => {
      const c = await cookie();
      await preview('/a', { cookie: c });
      await preview('/b', { cookie: c });

      expect(provider.connect).toHaveBeenCalledTimes(1);
    });

    it('sends COEP/CORP on refusals too, so the iframe shows the error', async () => {
      const res = await preview('/x');

      expect(res.status).toBe(401);
      expect(res.headers.get('cross-origin-embedder-policy')).toBe('credentialless');
      expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    });

    it('never redirects off the preview host', async () => {
      const res = await preview(`/__bolt_auth/${token()}//evil.com/x`);

      expect(res.headers.get('location')).toBe('/evil.com/x');
    });

    it('adds an error reporter to HTML pages so bolt sees preview errors', async () => {
      const c = await cookie();
      const page = await preview('/page', { cookie: c, 'sec-fetch-dest': 'iframe', 'accept-encoding': 'gzip, br' });
      const html = await page.text();

      // Asked uncompressed so the tag can be inserted; length follows the new body.
      expect(html).toContain('<HEAD><script src="/__bolt/preview-errors.js"></script><title>');
      expect(html).toContain('</HEAD>identity');
      expect(Number(page.headers.get('content-length'))).toBe(Buffer.byteLength(html));

      const script = await preview('/__bolt/preview-errors.js', { cookie: c });
      expect(script.headers.get('content-type')).toMatch(/javascript/);
      expect(await script.text()).toContain(JSON.stringify(ORIGIN));

      // Other responses pass through untouched.
      expect(await (await preview('/x', { cookie: c, 'accept-encoding': 'gzip' })).text()).toContain('hello /x');
    });

    it('answers 502 when the sandbox port is not reachable', async () => {
      provider.connect.mockRejectedValueOnce(new Error('no such port'));

      expect((await preview('/x', { cookie: await cookie() })).status).toBe(502);
    });
  });
});

describe('deploy routes and app hosts', () => {
  let server: ReturnType<typeof createServer>;
  let app: nodeHttp.Server;
  let base: string;
  const deploy = {
    deploy: vi.fn(async (_user: string, _id: string, name: string) => ({
      url: `https://${name}.apps.microo.dev`,
      name,
      port: 80,
    })),
    list: vi.fn(async () => [
      { name: 'todo', url: 'https://todo.apps.microo.dev', port: 80, createdAt: 1, running: true },
    ]),
    remove: vi.fn(async () => undefined),
    exists: vi.fn(async (name: string) => name === 'todo'),
    connect: vi.fn(async (name: string) => {
      if (name !== 'todo') {
        throw new Error(`no app ${name}`);
      }

      return net.connect((app.address() as AddressInfo).port, '127.0.0.1');
    }),
  };
  const manager = {
    has: vi.fn(() => true),
    evicted: vi.fn(() => false),
    touch: vi.fn(),
    assign: vi.fn(),
  };
  const authorize = vi.fn(grantOf as (q: any, need?: any) => Promise<Grant>);

  beforeEach(async () => {
    vi.clearAllMocks();
    app = nodeHttp.createServer((req, res) => {
      res.setHeader('set-cookie', 'sid=1; Domain=microo.dev; Path=/');
      res.end(
        `app host=${req.headers.host} fwd=${req.headers['x-forwarded-host']} secret=${req.headers['x-runtime-proxy-secret'] ?? ''}`,
      );
    });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    server = createServer(manager as any, () => ({}) as any, {} as any, undefined, {
      proxySecret: SECRET,
      internalSecret: INTERNAL,
      previewDomain: 'bolt.microo.dev',
      allowedOrigins: [ORIGIN, RAKIT_ORIGIN],
      authorize,
      appsDomain: 'apps.microo.dev',
      deploy,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    app.closeAllConnections();
    await new Promise((r) => server.close(r));
    await new Promise((r) => app.close(r));
  });

  const call = (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<{ status: number; headers: nodeHttp.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const [hostname, port] = base.split(':');
      const req = nodeHttp.request(
        {
          hostname,
          port: Number(port),
          path,
          method: init.method ?? 'GET',
          headers: { 'x-runtime-proxy-secret': SECRET, ...init.headers },
        },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
        },
      );
      req.on('error', reject);
      req.end(init.body);
    });
  const bolt = { origin: ORIGIN, 'x-auth-user': 'robby' };

  it('deploys from an owned sandbox only with login and the bolt origin', async () => {
    const body = JSON.stringify({ name: 'todo' });

    expect(
      (await call('/runtime/sandboxes/sb1/deploy', { method: 'POST', headers: { 'x-auth-user': 'robby' }, body }))
        .status,
    ).toBe(403);
    expect(
      (await call('/runtime/sandboxes/sb1/deploy', { method: 'POST', headers: { origin: ORIGIN }, body })).status,
    ).toBe(401);
    expect(
      (
        await call('/runtime/sandboxes/sb1/deploy', {
          method: 'POST',
          headers: { ...bolt, 'x-auth-user': 'erik' },
          body,
        })
      ).status,
    ).toBe(404);

    const ok = await call('/runtime/sandboxes/sb1/deploy', { method: 'POST', headers: bolt, body });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ url: 'https://todo.apps.microo.dev', name: 'todo', port: 80 });
    expect(deploy.deploy).toHaveBeenCalledWith('robby', 'sb1', 'todo', undefined);

    await call('/runtime/sandboxes/sb1/deploy', {
      method: 'POST',
      headers: bolt,
      body: '{"name":"todo","database":"postgres"}',
    });
    expect(deploy.deploy).toHaveBeenLastCalledWith('robby', 'sb1', 'todo', 'postgres');
  });

  it('serves the apps domain on deploy-config only to a logged-in user', async () => {
    expect((await call('/runtime/deploy-config', { headers: { origin: ORIGIN } })).status).toBe(401);

    const ok = await call('/runtime/deploy-config', { headers: bolt });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ appsDomain: 'apps.microo.dev' });
  });

  it('passes deploy failures through with their status and logs', async () => {
    const { DeployRequestError } = await import('../src/deploy-service.js');
    deploy.deploy.mockRejectedValueOnce(new DeployRequestError(422, 'Build failed', 'npm ERR!'));

    const res = await call('/runtime/sandboxes/sb1/deploy', { method: 'POST', headers: bolt, body: '{"name":"todo"}' });
    expect(res.status).toBe(422);
    expect(JSON.parse(res.body)).toEqual({ error: 'Build failed', logs: 'npm ERR!' });
  });

  it('lists and removes the user’s deployments', async () => {
    expect(JSON.parse((await call('/runtime/deployments', { headers: bolt })).body)).toHaveLength(1);
    expect(deploy.list).toHaveBeenCalledWith('robby');
    expect((await call('/runtime/deployments/todo', { method: 'DELETE', headers: bolt })).status).toBe(204);
    expect(deploy.remove).toHaveBeenCalledWith('robby', 'todo');
    expect(
      (await call('/runtime/deployments/todo', { method: 'DELETE', headers: { 'x-auth-user': 'robby' } })).status,
    ).toBe(403);
  });

  it('proxies a public app host with its real Host and without the proxy secret or parent-domain cookies', async () => {
    const res = await call('/', { headers: { host: 'todo.apps.microo.dev' } });

    expect(res.status).toBe(200);
    expect(res.body).toBe('app host=todo.apps.microo.dev fwd=todo.apps.microo.dev secret=');
    expect(res.headers['set-cookie']).toEqual(['sid=1; Path=/']);
    expect(deploy.connect).toHaveBeenCalledWith('todo');
  });

  it('404s unknown app hosts and answers the TLS hook only for existing apps', async () => {
    expect((await call('/', { headers: { host: 'nope.apps.microo.dev' } })).status).toBe(404);
    expect((await call('/runtime/tls-ask?domain=todo.apps.microo.dev')).status).toBe(200);
    expect((await call('/runtime/tls-ask?domain=nope.apps.microo.dev')).status).toBe(404);
    expect((await call('/runtime/tls-ask?domain=todo.evil.dev')).status).toBe(404);
  });

  it('still requires the proxy secret for app hosts', async () => {
    expect(
      (await call('/', { headers: { host: 'todo.apps.microo.dev', 'x-runtime-proxy-secret': 'wrong' } })).status,
    ).toBe(403);
  });
});
