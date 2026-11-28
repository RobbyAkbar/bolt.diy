import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { CapacityError, NotFoundError } from '../src/manager.js';
import type { SandboxOps } from '../src/sandbox-ops.js';
import { createServer } from '../src/server.js';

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
    get: vi.fn((owner: string, id: string) => (owner === 'robby' && id === 'sb1' ? { id, owner, chatId: '1', running: true } : undefined)),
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

  const provider = { exec: vi.fn(async () => session) };
  const stopWatch = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    files.clear();
    session = fakeSession();
    server = createServer(manager as any, () => ops, provider as any, { maxBodyBytes: 1024, maxSocketsPerSandbox: 3 });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => new Promise((r) => server.close(r)));

  const as = (user?: string): Record<string, string> => (user ? { 'x-auth-user': user } : {});
  const http = (path: string, init: RequestInit & { user?: string } = {}) =>
    fetch(`http://${base}${path}`, { ...init, headers: as(init.user ?? 'robby') });

  it('serves health without auth', async () => {
    expect(await (await fetch(`http://${base}/runtime/health`)).text()).toBe('ok');
  });

  it('rejects requests without a user and hides other users sandboxes', async () => {
    expect((await fetch(`http://${base}/runtime/sandboxes/sb1/fs?path=a`)).status).toBe(401);
    expect((await http('/runtime/sandboxes/sb1/fs?path=a', { user: 'erik' })).status).toBe(404);
  });

  it('opens a sandbox and maps capacity errors to 503', async () => {
    const ok = await http('/runtime/sandboxes', { method: 'POST', body: JSON.stringify({ chatId: '1' }) });
    expect(await ok.json()).toEqual({ id: 'sb1', workdir: '/home/project' });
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
});
