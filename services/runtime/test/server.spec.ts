import nodeHttp from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { CapacityError, NotFoundError } from '../src/manager.js';
import type { SandboxOps } from '../src/sandbox-ops.js';
import { signToken } from '../src/preview.js';
import { createServer, isDockerNetwork } from '../src/server.js';

const HEX = '0123456789abcdef';
const SECRET = 'sec';
const ORIGIN = 'https://bolt.microo.dev';

function fakeSession() {
  let onData: (c: Uint8Array) => void = () => undefined;
  let resolveExit!: (code: number) => void;

  return {
    write: vi.fn(),
    end: vi.fn(),
    onData: vi.fn((cb: (c: Uint8Array) => void) => (onData = cb)),
    emit: (text: string) => onData(new TextEncoder().encode(text)),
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

  const manager = {
    open: vi.fn(async () => ({ id: 'sb1', workdir: '/home/project' })),
    get: vi.fn((owner: string, id: string) =>
      owner === 'robby' && (id === 'sb1' || id === HEX) ? { id, owner, chatId: '1', running: true } : undefined,
    ),
    has: vi.fn((id: string) => id === 'sb1' || id === HEX),
    touch: vi.fn(),
    stop: vi.fn(async (owner: string) => {
      if (owner !== 'robby') {
        throw new NotFoundError('Sandbox not found');
      }
    }),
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
  };

  let target: nodeHttp.Server;
  let targetPort: number;
  const provider = {
    exec: vi.fn(async () => session),
    connect: vi.fn(async () => net.connect(targetPort, '127.0.0.1')),
  };
  const stopWatch = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    files.clear();
    session = fakeSession();
    target = nodeHttp.createServer((req, res) => {
      res.setHeader('set-cookie', 'app=1; Domain=bolt.microo.dev; Path=/');
      res.end(`hello ${req.url} host=${req.headers.host} fwd=${req.headers['x-forwarded-host']} cookie=${req.headers.cookie ?? ''}`);
    });
    new WebSocketServer({ server: target }).on('connection', (s) => s.on('message', (m) => s.send(`echo ${m}`)));
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    targetPort = (target.address() as AddressInfo).port;
    server = createServer(
      manager as any,
      () => ops,
      provider as any,
      { maxBodyBytes: 1024, maxSocketsPerSandbox: 3 },
      { proxySecret: SECRET, previewDomain: 'bolt.microo.dev', allowedOrigin: ORIGIN },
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

  it('serves health without auth', async () => {
    expect(await (await fetch(`http://${base}/runtime/health`)).text()).toBe('ok');
  });

  it('rejects requests without a user and hides other users sandboxes', async () => {
    expect((await fetch(`http://${base}/runtime/sandboxes/sb1/fs?path=a`, { headers: as() })).status).toBe(401);
    expect((await http('/runtime/sandboxes/sb1/fs?path=a', { user: 'erik' })).status).toBe(404);
  });

  it('opens a sandbox and maps capacity errors to 503', async () => {
    const ok = await http('/runtime/sandboxes', { method: 'POST', body: JSON.stringify({ chatId: '1' }) });
    expect(await ok.json()).toEqual({ id: 'sb1', workdir: '/home/project', previewDomain: 'bolt.microo.dev' });
    expect(manager.open).toHaveBeenCalledWith('robby', '1');

    manager.open.mockRejectedValueOnce(new CapacityError('All 3 sandboxes are busy. Try again in a few minutes.'));
    const busy = await http('/runtime/sandboxes', { method: 'POST', body: JSON.stringify({ chatId: '2' }) });
    expect(busy.status).toBe(503);
    expect(await busy.json()).toEqual({ error: 'All 3 sandboxes are busy. Try again in a few minutes.' });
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
    expect((await http('/runtime/sandboxes/sb1/fs/mkdir', { method: 'POST', body: JSON.stringify({ path: 'x', recursive: true }) })).status).toBe(204);
    expect(ops.mkdir).toHaveBeenCalledWith('x', true);
    expect((await http('/runtime/sandboxes/sb1/fs/rm', { method: 'POST', body: JSON.stringify({ path: 'x', recursive: true }) })).status).toBe(204);
    expect(ops.rm).toHaveBeenCalledWith('x', { recursive: true, force: false });
  });

  const ws = (path: string, user: string | undefined = 'robby') =>
    new WebSocket(`ws://${base}${path}`, { headers: as(user) });

  it('refuses cross-site writes and WebSockets (CSRF)', async () => {
    const post = (headers: Record<string, string>) =>
      fetch(`http://${base}/runtime/sandboxes`, {
        method: 'POST',
        headers: { 'x-runtime-proxy-secret': SECRET, 'x-auth-user': 'robby', ...headers },
        body: JSON.stringify({ chatId: '1' }),
      });

    expect((await post({ origin: 'https://evil.com' })).status).toBe(403);
    expect((await post({})).status).toBe(403);
    expect((await post({ origin: ORIGIN })).status).toBe(200);
    // Same-origin GETs may omit Origin.
    expect(
      (await fetch(`http://${base}/runtime/sandboxes/sb1/fs/dir?path=.`, { headers: { 'x-runtime-proxy-secret': SECRET, 'x-auth-user': 'robby' } }))
        .status,
    ).toBe(200);

    const evil = new WebSocket(`ws://${base}/runtime/sandboxes/sb1/events`, {
      headers: { 'x-runtime-proxy-secret': SECRET, 'x-auth-user': 'robby', origin: 'https://evil.com' },
    });
    expect(await new Promise<number>((r) => evil.on('unexpected-response', (_req, res) => r(res.statusCode!)))).toBe(403);
  });

  it('refuses WebSocket upgrades for other users', async () => {
    const socket = ws('/runtime/sandboxes/sb1/events', 'erik');
    const status = await new Promise<number>((r) => socket.on('unexpected-response', (_req, res) => r(res.statusCode!)));
    expect(status).toBe(404);
  });

  it('streams exec stdin/stdout, forwards resize, and ends with an exit frame', async () => {
    const socket = ws(`/runtime/sandboxes/sb1/exec?argv=${encodeURIComponent('["bash","-i"]')}&tty=1&cols=80&rows=24`);
    const frames: string[] = [];
    socket.on('message', (d) => frames.push(d.toString()));
    await new Promise((r) => socket.on('open', r));
    await vi.waitFor(() => expect(provider.exec).toHaveBeenCalledWith('sb1', ['bash', '-i'], { tty: true, stdin: true, cols: 80, rows: 24 }));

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

  it('survives malformed control frames and failing resizes', async () => {
    session.resize.mockRejectedValue(new Error('exec gone'));
    const socket = ws(`/runtime/sandboxes/sb1/exec?argv=${encodeURIComponent('["bash"]')}`);
    await new Promise((r) => socket.on('open', r));
    await vi.waitFor(() => expect(provider.exec).toHaveBeenCalled());

    for (const frame of ['\u0000', '\u0000garbage', '\u0000null', '\u0000{"type":"resize","cols":"x"}', '\u0000{"type":"resize","cols":10,"rows":5}']) {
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

  it('shares one watcher per sandbox and caps sockets', async () => {
    const open = () =>
      new Promise<WebSocket>((resolve, reject) => {
        const s = ws('/runtime/sandboxes/sb1/events');
        s.on('open', () => resolve(s));
        s.on('unexpected-response', (_req, res) => reject(res.statusCode));
      });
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
    expect((await mine.json()).url).toMatch(new RegExp(`^https://p-${HEX}-5173\\.bolt\\.microo\\.dev/__bolt_auth/[^/]+$`));
    expect((await http(`/runtime/sandboxes/${HEX}/preview-token?port=5173`, { user: 'erik' })).status).toBe(404);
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
      expect((await preview(`/__bolt_auth/${token({ owner: 'erik' })}`)).status).toBe(401);
      expect((await preview('/x', { cookie: `bolt_preview=${token({ port: 3000 })}` })).status).toBe(401);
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

    it('answers 502 when the sandbox port is not reachable', async () => {
      provider.connect.mockRejectedValueOnce(new Error('no such port'));

      expect((await preview('/x', { cookie: await cookie() })).status).toBe(502);
    });
  });
});
