import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRemoteRuntime, RuntimeUnavailableError } from './remote';

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  listeners: Record<string, ((event: any) => void)[]> = {};

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
    queueMicrotask(() => this.emit('open', {}));
  }

  addEventListener(type: string, cb: (event: any) => void) {
    (this.listeners[type] ??= []).push(cb);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.emit('close', {});
  }

  emit(type: string, event: any) {
    if (type === 'open') {
      this.readyState = 1;
    }

    if (type === 'close') {
      this.readyState = 3;
    }

    (this.listeners[type] ?? []).forEach((cb) => cb(event));
  }

  message(data: string) {
    this.emit('message', { data });
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function setup({
  sandboxId = '0123456789abcdef' as string | null,
  openFresh = false,
  openStatus = 200,
  failNextFs = 0,
  visibility = () => 'visible' as DocumentVisibilityState,
  evicted = false,
  onEvicted = undefined as (() => void) | undefined,
} = {}) {
  let fsFailures = failNextFs;

  const files = new Map<string, string>([
    ['/home/project/a.ts', 'export {}'],
    ['/home/project/big.dll', 'x'.repeat(1024 * 1024 + 1)],
  ]);

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://bolt.microo.dev');
    const method = init?.method ?? 'GET';

    if (url.pathname === '/runtime/sandboxes' && method === 'POST') {
      return openStatus === 200
        ? json({ id: 'sb1', workdir: '/home/project', previewDomain: 'bolt.microo.dev', fresh: openFresh })
        : json({ error: 'All 3 sandboxes are busy. Try again in a few minutes.' }, openStatus);
    }

    if (url.pathname.startsWith('/runtime/sandboxes/sb1/fs') && evicted) {
      return json({ error: 'Workspace stopped: its user opened another workspace', code: 'evicted' }, 409);
    }

    if (url.pathname.startsWith('/runtime/sandboxes/sb1/fs') && fsFailures > 0) {
      fsFailures--;
      return json({ error: 'Internal error' }, 500);
    }

    if (url.pathname === '/runtime/sandboxes/sb1/fs' && method === 'GET') {
      const content = files.get(url.searchParams.get('path')!);

      return content === undefined
        ? json({ error: 'No such file or directory', code: 'ENOENT' }, 404)
        : new Response(content);
    }

    if (url.pathname === '/runtime/sandboxes/sb1/fs' && method === 'PUT') {
      return new Response(null, { status: 204 });
    }

    if (url.pathname === '/runtime/sandboxes/sb1/fs/dir') {
      return json([
        { name: 'src', type: 'dir' },
        { name: 'a.ts', type: 'file' },
      ]);
    }

    if (url.pathname === '/runtime/sandboxes/sb1/preview-token') {
      return json({ url: `https://p-sb1-${url.searchParams.get('port')}.bolt.microo.dev/?__bolt_token=t` });
    }

    return new Response(null, { status: 204 });
  });

  let currentSandboxId: string | undefined = sandboxId ?? undefined;

  const idListeners = new Set<(id: string) => void>();

  const messages = new EventTarget();
  const onPreviewError = vi.fn();

  const runtime = createRemoteRuntime({
    baseUrl: '/runtime',
    origin: 'https://bolt.microo.dev',
    messages,
    onPreviewError,
    sandboxId: () => currentSandboxId,
    onSandboxId: (cb: (id: string) => void) => {
      idListeners.add(cb);
      return () => idListeners.delete(cb);
    },
    fetch: fetchMock as typeof fetch,
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    visibility,
    onEvicted,
  });
  const setSandboxId = (id: string) => {
    currentSandboxId = id;
    idListeners.forEach((cb) => cb(id));
  };

  return { runtime, fetchMock, setSandboxId, messages, onPreviewError };
}

const calls = (fetchMock: ReturnType<typeof setup>['fetchMock'], method: string, path: string) =>
  fetchMock.mock.calls.filter(
    ([input, init]) => (init?.method ?? 'GET') === method && new URL(String(input), 'https://x').pathname === path,
  );

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('createRemoteRuntime', () => {
  beforeEach(() => {
    FakeSocket.all = [];
  });

  it('describes itself as the remote Linux runtime', () => {
    const { runtime } = setup();

    expect(runtime.kind).toBe('remote');
    expect(runtime.workdir).toBe('/home/project');
  });

  it('maps fs calls onto the runtime service HTTP API', async () => {
    const { runtime, fetchMock } = setup();

    await runtime.fs.writeFile('src/a.ts', 'x');

    const [input, init] = calls(fetchMock, 'PUT', '/runtime/sandboxes/sb1/fs')[0];
    expect(String(input)).toBe('/runtime/sandboxes/sb1/fs?path=src%2Fa.ts');
    expect(init?.body).toBe('x');

    expect(await runtime.fs.readFile('/home/project/a.ts', 'utf-8')).toBe('export {}');
    expect(new TextDecoder().decode(await runtime.fs.readFile('/home/project/a.ts'))).toBe('export {}');
    await expect(runtime.fs.readFile('nope')).rejects.toMatchObject({ code: 'ENOENT' });

    const entries = await runtime.fs.readdir('.', { withFileTypes: true });
    expect(entries.map((e) => [e.name, e.isDirectory(), e.isFile()])).toEqual([
      ['src', true, false],
      ['a.ts', false, true],
    ]);
    expect(await runtime.fs.readdir('.')).toEqual(['src', 'a.ts']);
  });

  it('waits for the project sandbox id before opening the sandbox, and opens it once', async () => {
    const { runtime, fetchMock, setSandboxId } = setup({ sandboxId: null });

    runtime.watchPaths({ include: ['/home/project/**'] }, () => undefined);

    const write = runtime.fs.writeFile('a.ts', 'x');
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();

    setSandboxId('0123456789abcdef');
    await write;
    await runtime.fs.writeFile('b.ts', 'y');

    const opens = calls(fetchMock, 'POST', '/runtime/sandboxes');
    expect(opens).toHaveLength(1);
    expect(JSON.parse(String(opens[0][1]?.body))).toEqual({ sandboxId: '0123456789abcdef' });
    expect(FakeSocket.all.map((s) => s.url)).toEqual(['wss://bolt.microo.dev/runtime/sandboxes/sb1/events']);
  });

  it('opens the sandbox with the id of the project', async () => {
    const { runtime, fetchMock } = setup();
    await runtime.fs.writeFile('a.ts', 'x');

    const opens = calls(fetchMock, 'POST', '/runtime/sandboxes');
    expect(opens).toHaveLength(1);
    expect(String(opens[0][1]?.body)).toBe('{"sandboxId":"0123456789abcdef"}');
  });

  it('fresh() forwards the answer of the open call', async () => {
    expect(await setup({ openFresh: true }).runtime.remote!.fresh()).toBe(true);
    expect(await setup({ openFresh: false }).runtime.remote!.fresh()).toBe(false);
  });

  it('settle() POSTs /restored, and swallows failures', async () => {
    const { runtime, fetchMock } = setup();
    await runtime.remote!.settle();

    expect(calls(fetchMock, 'POST', '/runtime/sandboxes/sb1/restored')).toHaveLength(1);

    fetchMock.mockRejectedValue(new Error('offline'));
    await expect(runtime.remote!.settle()).resolves.toBeUndefined();
  });

  it('runs exec through a WebSocket and reports output and exit code', async () => {
    const { runtime } = setup();
    const process = await runtime.exec('npm test');
    const socket = FakeSocket.all.at(-1)!;

    expect(socket.url).toBe(
      `wss://bolt.microo.dev/runtime/sandboxes/sb1/exec?argv=${encodeURIComponent('["bash","-lc","npm test"]')}`,
    );

    const reader = process.output.getReader();
    socket.message('ok\n');
    expect((await reader.read()).value).toBe('ok\n');

    process.resize({ cols: 100, rows: 30 });
    expect(socket.sent).toContain('\u0000{"type":"resize","cols":100,"rows":30}');

    await process.input.getWriter().write('y\n');
    expect(socket.sent).toContain('y\n');

    socket.message('\u0000{"type":"exit","code":3}');
    expect(await process.exit).toBe(3);
    expect((await reader.read()).done).toBe(true);
  });

  it('starts an interactive bash with a terminal size for shells', async () => {
    const { runtime } = setup();
    await runtime.spawnShell({ terminal: { cols: 80, rows: 24 } });

    expect(FakeSocket.all.at(-1)!.url).toBe(
      `wss://bolt.microo.dev/runtime/sandboxes/sb1/exec?argv=${encodeURIComponent('["bash","-i"]')}&tty=1&cols=80&rows=24`,
    );
  });

  it("does not send Ctrl-C to an idle interactive bash (it would eat the next command's first characters)", async () => {
    const { runtime } = setup();
    const shell = await runtime.spawnShell({ terminal: { cols: 80, rows: 24 } });
    const socket = FakeSocket.all.at(-1)!;
    const input = shell.input.getWriter();
    const reader = shell.output.getReader();

    socket.message('\u001b]654;interactive\u0007');
    await reader.read();
    await input.write('\u0003');
    expect(socket.sent).not.toContain('\u0003');

    await input.write('npm run dev\n');
    await input.write('\u0003');
    expect(socket.sent).toEqual(['npm run dev\n', '\u0003']);

    socket.message('\u001b]654;exit=130:130\u0007\u001b]654;prompt\u0007');
    await reader.read();
    await input.write('\u0003');
    expect(socket.sent).toEqual(['npm run dev\n', '\u0003']);
  });

  it('turns port events into preview URLs', async () => {
    const { runtime } = setup();
    const port = vi.fn();
    const ready = vi.fn();
    runtime.on('port', port);
    runtime.on('server-ready', ready);
    await runtime.fs.readdir('.');

    FakeSocket.all[0].message(JSON.stringify({ type: 'port', port: 5173, state: 'open' }));
    await vi.waitFor(() =>
      expect(port).toHaveBeenCalledWith(5173, 'open', 'https://p-sb1-5173.bolt.microo.dev/?__bolt_token=t'),
    );
    expect(ready).toHaveBeenCalledWith(5173, 'https://p-sb1-5173.bolt.microo.dev/?__bolt_token=t');

    FakeSocket.all[0].message(JSON.stringify({ type: 'port', port: 5173, state: 'close' }));
    await vi.waitFor(() => expect(port).toHaveBeenCalledWith(5173, 'close', expect.any(String)));
  });

  it('mints a fresh preview link on demand (the one from the port event expires)', async () => {
    const { runtime, fetchMock } = setup();
    runtime.on('port', vi.fn());
    await runtime.fs.readdir('.');
    FakeSocket.all[0].message(JSON.stringify({ type: 'port', port: 5173, state: 'open' }));
    await flush();

    expect(await runtime.previewUrl?.(5173)).toBe('https://p-sb1-5173.bolt.microo.dev/?__bolt_token=t');
    expect(calls(fetchMock, 'GET', '/runtime/sandboxes/sb1/preview-token')).toHaveLength(2);
  });

  it('ignores ephemeral and database ports (each preview costs a TLS certificate)', async () => {
    const { runtime, fetchMock } = setup();
    const port = vi.fn();
    runtime.on('port', port);
    await runtime.fs.readdir('.');

    // Ephemeral tooling ports, and databases/brokers the app talks to: none of them serve a page.
    for (const p of [38909, 5432, 3306, 1433, 6379, 27017]) {
      FakeSocket.all[0].message(JSON.stringify({ type: 'port', port: p, state: 'open' }));
    }

    await flush();

    expect(port).not.toHaveBeenCalled();
    expect(calls(fetchMock, 'GET', '/runtime/sandboxes/sb1/preview-token')).toHaveLength(0);
  });

  it('reports errors posted by an open preview, and ignores other senders', async () => {
    const { runtime, messages, onPreviewError } = setup();
    runtime.on('port', vi.fn());
    await runtime.fs.readdir('.');
    FakeSocket.all[0].message(JSON.stringify({ type: 'port', port: 5173, state: 'open' }));
    await flush();

    const error = { type: 'bolt-preview-error', kind: 'PREVIEW_UNCAUGHT_EXCEPTION', message: 'boom', stack: 's' };
    const location = { pathname: '/a', search: '', hash: '' };
    messages.dispatchEvent(
      new MessageEvent('message', { origin: 'https://evil.example', data: { ...error, ...location } }),
    );
    messages.dispatchEvent(
      new MessageEvent('message', { origin: 'https://p-sb1-5173.bolt.microo.dev', data: { ...error, ...location } }),
    );

    expect(onPreviewError).toHaveBeenCalledTimes(1);
    expect(onPreviewError).toHaveBeenCalledWith({
      type: 'PREVIEW_UNCAUGHT_EXCEPTION',
      message: 'boom',
      stack: 's',
      port: 5173,
      ...location,
    });
  });

  it('delivers watch events with file content, honouring excludes', async () => {
    const { runtime } = setup();
    const cb = vi.fn();
    runtime.watchPaths(
      {
        include: ['/home/project/**'],
        exclude: ['**/package-lock.json', '**/bin/Debug', '**/obj'],
        includeContent: true,
      },
      cb,
    );
    await runtime.fs.readdir('.');

    FakeSocket.all[0].message(
      JSON.stringify({
        type: 'watch',
        events: [
          { type: 'add_file', path: '/home/project/a.ts' },
          { type: 'change', path: '/home/project/package-lock.json' },
          { type: 'add_file', path: '/home/project/src/bin/Debug/net10.0/app.dll' },
          { type: 'add_file', path: '/home/project/src/obj/project.assets.json' },
          { type: 'remove_file', path: '/home/project/old.ts' },
          { type: 'add_file', path: '/home/project/big.dll' },
        ],
      }),
    );

    await vi.waitFor(() => expect(cb).toHaveBeenCalled());

    const [events] = cb.mock.calls[0];
    expect(events.map((e: { type: string; path: string }) => [e.type, e.path])).toEqual([
      ['add_file', '/home/project/a.ts'],
      ['remove_file', '/home/project/old.ts'],
      ['add_file', '/home/project/big.dll'],
    ]);
    expect(new TextDecoder().decode(events[0].buffer)).toBe('export {}');

    // Too large to send along: flagged, so it is not mistaken for an empty file.
    expect(events[2]).toEqual({ type: 'add_file', path: '/home/project/big.dll', contentOmitted: true });
  });

  it('reconnects the events socket and re-opens the sandbox after it drops', async () => {
    vi.useFakeTimers();

    try {
      const { runtime, fetchMock } = setup();
      await runtime.fs.readdir('.');
      expect(calls(fetchMock, 'POST', '/runtime/sandboxes')).toHaveLength(1);

      FakeSocket.all[0].close();
      await vi.advanceTimersByTimeAsync(1500);

      expect(calls(fetchMock, 'POST', '/runtime/sandboxes')).toHaveLength(2);
      expect(FakeSocket.all.filter((s) => s.url.endsWith('/events'))).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('run status and heartbeat', () => {
    const run = (status: unknown) => JSON.stringify({ type: 'run', status });

    it('forwards run messages to run-status listeners', async () => {
      const { runtime } = setup();
      const listener = vi.fn();
      const off = runtime.on('run-status', listener);
      await runtime.fs.readdir('.');

      FakeSocket.all[0].message(run({ state: 'running' }));
      expect(listener).toHaveBeenCalledWith({ state: 'running' });

      off();
      FakeSocket.all[0].message(run({ state: 'stopped' }));
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('replays the last run status to a late listener, also after a reconnect', async () => {
      vi.useFakeTimers();

      try {
        const { runtime } = setup();
        await runtime.fs.readdir('.');
        FakeSocket.all[0].message(run({ state: 'running' }));

        const late = vi.fn();
        runtime.on('run-status', late);
        expect(late).toHaveBeenCalledWith({ state: 'running' });

        FakeSocket.all[0].close();
        await vi.advanceTimersByTimeAsync(1500);

        const afterReconnect = vi.fn();
        runtime.on('run-status', afterReconnect);
        expect(afterReconnect).toHaveBeenCalledWith({ state: 'running' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends a ping every 4 minutes while visible', async () => {
      vi.useFakeTimers();

      try {
        const { runtime } = setup();
        await runtime.fs.readdir('.');

        const socket = FakeSocket.all[0];

        await vi.advanceTimersByTimeAsync(239_000);
        expect(socket.sent).toEqual([]);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(socket.sent).toEqual([JSON.stringify({ type: 'ping' })]);
        await vi.advanceTimersByTimeAsync(240_000);
        expect(socket.sent).toHaveLength(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends no ping while hidden', async () => {
      vi.useFakeTimers();

      try {
        const { runtime } = setup({ visibility: () => 'hidden' });
        await runtime.fs.readdir('.');

        await vi.advanceTimersByTimeAsync(600_000);
        expect(FakeSocket.all[0].sent).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('stops pinging after the events socket closes', async () => {
      vi.useFakeTimers();

      try {
        const { runtime } = setup();
        await runtime.fs.readdir('.');

        const socket = FakeSocket.all[0];
        socket.close();

        await vi.advanceTimersByTimeAsync(239_000); // the closed socket must stay silent
        expect(socket.sent).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('re-opens a stopped sandbox and retries the call once', async () => {
    const { runtime, fetchMock } = setup({ failNextFs: 1 });

    expect(await runtime.fs.readdir('.')).toEqual(['src', 'a.ts']);
    expect(calls(fetchMock, 'POST', '/runtime/sandboxes')).toHaveLength(2);
  });

  it("a sandbox stopped for the user's other workspace is not opened again: the page is told once and its calls fail", async () => {
    const onEvicted = vi.fn();
    const { runtime, fetchMock } = setup({ evicted: true, onEvicted });

    // What the autosave poll does every 30 s, on a visible page too: it must not stop the workspace the user moved to.
    await expect(runtime.fs.readdir('.')).rejects.toBeInstanceOf(RuntimeUnavailableError);
    await expect(runtime.fs.readFile('a.ts')).rejects.toBeInstanceOf(RuntimeUnavailableError);

    expect(calls(fetchMock, 'POST', '/runtime/sandboxes')).toHaveLength(1);
    expect(onEvicted).toHaveBeenCalledTimes(1);

    // A dropped events socket (network blip, service restart) does not take it back either.
    vi.useFakeTimers();

    try {
      FakeSocket.all[0].close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls(fetchMock, 'POST', '/runtime/sandboxes')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces a full service as RuntimeUnavailableError with its message', async () => {
    const { runtime } = setup({ openStatus: 503 });

    await expect(runtime.fs.readdir('.')).rejects.toThrow(
      new RuntimeUnavailableError('All 3 sandboxes are busy. Try again in a few minutes.'),
    );
  });
});
