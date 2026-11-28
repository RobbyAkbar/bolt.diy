import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { DockerProvider } from './docker-provider.js';
import { CapacityError, NotFoundError, SandboxManager } from './manager.js';
import { resolveProjectPath } from './parse.js';
import type { SandboxProvider } from './provider.js';
import { createSandboxOps, type SandboxOps } from './sandbox-ops.js';

type Manager = Pick<SandboxManager, 'open' | 'get' | 'touch' | 'stop'>;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

const SANDBOX_ROUTE = /^\/runtime\/sandboxes\/([0-9a-z]+)(\/.*)?$/;
const CONTROL = '\u0000';
const KEEPALIVE_MS = 60_000;

export interface ServerLimits {
  maxBodyBytes: number;
  maxSocketsPerSandbox: number;
}

const DEFAULT_LIMITS: ServerLimits = { maxBodyBytes: 50 * 1024 * 1024, maxSocketsPerSandbox: 8 };

async function body(req: http.IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    size += (chunk as Buffer).length;

    if (size > max) {
      throw new HttpError(413, `Request body is larger than ${max} bytes`);
    }

    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks);
}

/** Parses a client control frame; anything malformed is ignored rather than allowed to throw. */
function parseControl(text: string): { type: 'resize'; cols: number; rows: number } | { type: 'kill' } | undefined {
  try {
    const control = JSON.parse(text);
    const positive = (n: unknown) => Number.isInteger(n) && (n as number) > 0 && (n as number) < 10_000;

    if (control?.type === 'resize' && positive(control.cols) && positive(control.rows)) {
      return { type: 'resize', cols: control.cols, rows: control.rows };
    }

    return control?.type === 'kill' ? { type: 'kill' } : undefined;
  } catch {
    return undefined;
  }
}

const ignore = () => undefined;

/** Validates the user-supplied path; ops resolve it again themselves. */
function projectPath(value: unknown): string {
  if (typeof value !== 'string' || !value) {
    throw new HttpError(400, 'path is required');
  }

  try {
    resolveProjectPath(value);
  } catch (error) {
    throw new HttpError(400, (error as Error).message);
  }

  return value;
}

function send(res: http.ServerResponse, status: number, payload?: unknown) {
  if (payload === undefined) {
    res.writeHead(status).end();
  } else if (payload instanceof Uint8Array) {
    res.writeHead(status, { 'content-type': 'application/octet-stream' }).end(payload);
  } else {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
  }
}

export function createServer(
  manager: Manager,
  opsFor: (id: string) => SandboxOps,
  provider: Pick<SandboxProvider, 'exec'>,
  limits: ServerLimits = DEFAULT_LIMITS,
) {
  const wss = new WebSocketServer({ noServer: true });
  const json = async (req: http.IncomingMessage) => {
    try {
      return JSON.parse((await body(req, limits.maxBodyBytes)).toString('utf8') || '{}');
    } catch (error) {
      throw error instanceof HttpError ? error : new HttpError(400, 'Invalid JSON body');
    }
  };
  const sockets = new Map<string, number>();

  // One watcher per sandbox, fanned out to its sockets: watchers share one inotify budget across sandboxes.
  const watchers = new Map<string, { subscribers: Set<WebSocket>; stop: () => void }>();

  // Identity comes only from Caddy's X-Auth-User; the service must never be reachable without Caddy in front.
  const userOf = (req: http.IncomingMessage) => {
    const user = req.headers['x-auth-user'];

    if (typeof user !== 'string' || !user) {
      throw new HttpError(401, 'Not authenticated');
    }

    return user;
  };

  const sandboxOf = (req: http.IncomingMessage, url: URL) => {
    const user = userOf(req);
    const match = SANDBOX_ROUTE.exec(url.pathname);

    if (!match || !manager.get(user, match[1])) {
      throw new HttpError(404, 'Sandbox not found');
    }

    manager.touch(match[1]);

    return { user, id: match[1], rest: match[2] ?? '' };
  };

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://runtime');

    if (url.pathname === '/runtime/health') {
      return res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    }

    if (url.pathname === '/runtime/sandboxes' && req.method === 'POST') {
      const user = userOf(req);
      const { chatId } = await json(req);

      if (typeof chatId !== 'string' || !chatId) {
        throw new HttpError(400, 'chatId is required');
      }

      return send(res, 200, await manager.open(user, chatId));
    }

    const { user, id, rest } = sandboxOf(req, url);
    const ops = opsFor(id);
    const route = `${req.method} ${rest}`;

    switch (route) {
      case 'DELETE ':
        await manager.stop(user, id);
        return send(res, 204);
      case 'GET /fs':
        return send(res, 200, await ops.readFile(projectPath(url.searchParams.get('path'))));
      case 'PUT /fs': {
        const path = projectPath(url.searchParams.get('path'));
        await ops.writeFile(path, new Uint8Array(await body(req, limits.maxBodyBytes)));

        return send(res, 204);
      }
      case 'GET /fs/dir':
        return send(res, 200, await ops.readdir(projectPath(url.searchParams.get('path'))));
      case 'POST /fs/mkdir': {
        const { path, recursive } = await json(req);
        await ops.mkdir(projectPath(path), Boolean(recursive));

        return send(res, 204);
      }
      case 'POST /fs/rm': {
        const { path, recursive, force } = await json(req);
        await ops.rm(projectPath(path), { recursive: Boolean(recursive), force: Boolean(force) });

        return send(res, 204);
      }
      default:
        throw new HttpError(404, 'Not found');
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (error instanceof HttpError) {
        return send(res, error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
      }

      if (error instanceof CapacityError) {
        return send(res, 503, { error: error.message });
      }

      if (error instanceof NotFoundError) {
        return send(res, 404, { error: error.message });
      }

      if (error?.code === 'ENOENT') {
        return send(res, 404, { error: error.message, code: 'ENOENT' });
      }

      if (error?.code === 'EFBIG') {
        return send(res, 413, { error: error.message, code: 'EFBIG' });
      }

      console.error('[runtime]', req.method, req.url, error);
      send(res, 500, { error: 'Internal error' });
    });
  });

  function keepAlive(socket: WebSocket, id: string) {
    const timer = setInterval(() => manager.touch(id), KEEPALIVE_MS);
    socket.on('close', () => clearInterval(timer));
  }

  async function onExec(socket: WebSocket, id: string, url: URL) {
    const argv = JSON.parse(url.searchParams.get('argv') ?? 'null');

    if (!Array.isArray(argv) || !argv.length || !argv.every((a) => typeof a === 'string')) {
      return socket.close(1008, 'argv must be a non-empty JSON array of strings');
    }

    const tty = url.searchParams.get('tty') === '1';
    const cols = Number(url.searchParams.get('cols')) || undefined;
    const rows = Number(url.searchParams.get('rows')) || undefined;

    // Listen before the exec exists: input typed early is queued, and a client that leaves while the process
    // is starting still gets it killed.
    let session: Awaited<ReturnType<typeof provider.exec>> | undefined;
    let closed = false;
    let exited = false;
    const early: string[] = [];

    const onFrame = (text: string, isBinary: boolean) => {
      if (isBinary || !text.startsWith(CONTROL)) {
        return session ? session.write(text) : early.push(text);
      }

      const control = parseControl(text.slice(1));

      if (control?.type === 'resize') {
        session?.resize(control.cols, control.rows).catch(ignore);
      } else if (control?.type === 'kill') {
        session?.kill().catch(ignore);
      }
    };

    socket.on('message', (data, isBinary) => {
      manager.touch(id);
      onFrame(data.toString(), isBinary);
    });
    socket.on('close', () => {
      closed = true;

      if (session && !exited) {
        session.kill().catch(ignore);
      }
    });

    session = await provider.exec(id, argv, { tty, stdin: true, ...(cols && rows ? { cols, rows } : {}) });

    if (closed) {
      return session.kill().catch(ignore);
    }

    session.onData((chunk) => socket.readyState === socket.OPEN && socket.send(Buffer.from(chunk).toString('utf8')));
    early.splice(0).forEach((text) => session!.write(text));

    const code = await session.exit.catch(() => -1);
    exited = true;

    if (socket.readyState === socket.OPEN) {
      socket.send(CONTROL + JSON.stringify({ type: 'exit', code }));
      socket.close(1000);
    }
  }

  function onEvents(socket: WebSocket, id: string) {
    let watcher = watchers.get(id);

    if (!watcher) {
      const subscribers = new Set<WebSocket>();
      const push = (message: unknown) => {
        const text = JSON.stringify(message);
        subscribers.forEach((s) => s.readyState === s.OPEN && s.send(text));
      };
      const ops = opsFor(id);
      const stopWatch = ops.watch((events) => push({ type: 'watch', events }));
      const stopPorts = ops.watchPorts((port, state) => push({ type: 'port', port, state }));
      watcher = {
        subscribers,
        stop: () => {
          stopWatch();
          stopPorts();
        },
      };
      watchers.set(id, watcher);
    }

    const current = watcher;
    current.subscribers.add(socket);
    socket.on('close', () => {
      current.subscribers.delete(socket);

      if (!current.subscribers.size) {
        current.stop();
        watchers.delete(id);
      }
    });
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://runtime');

    try {
      const { id, rest } = sandboxOf(req, url);

      if (rest !== '/exec' && rest !== '/events') {
        throw new HttpError(404, 'Not found');
      }

      if ((sockets.get(id) ?? 0) >= limits.maxSocketsPerSandbox) {
        throw new HttpError(429, 'Too many connections to this sandbox');
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        sockets.set(id, (sockets.get(id) ?? 0) + 1);
        ws.on('close', () => sockets.set(id, (sockets.get(id) ?? 1) - 1));
        keepAlive(ws, id);

        if (rest === '/exec') {
          onExec(ws, id, url).catch((error) => {
            console.error('[runtime] exec', error);
            ws.close(1011, 'exec failed');
          });
        } else {
          onEvents(ws, id);
        }
      });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
    }
  });

  return server;
}

const minutes = (name: string, fallback: number) => Number(process.env[name] ?? fallback) * 60_000;

export async function main() {
  const socketPath = process.env.RUNTIME_DOCKER_SOCKET;

  if (!socketPath) {
    throw new Error('RUNTIME_DOCKER_SOCKET is required');
  }

  const provider = new DockerProvider(socketPath);
  const manager = new SandboxManager(provider, {
    image: process.env.RUNTIME_IMAGE ?? 'bolt-sandbox:latest',
    cpus: Number(process.env.RUNTIME_CPUS ?? 1),
    memoryMb: Number(process.env.RUNTIME_MEMORY_MB ?? 1536),
    pids: Number(process.env.RUNTIME_PIDS ?? 512),
    maxPerUser: Number(process.env.RUNTIME_MAX_PER_USER ?? 1),
    maxGlobal: Number(process.env.RUNTIME_MAX_GLOBAL ?? 3),
    idleStopMs: minutes('RUNTIME_IDLE_STOP_MIN', 30),
    preemptIdleMs: minutes('RUNTIME_PREEMPT_IDLE_MIN', 10),
    volumeTtlMs: minutes('RUNTIME_VOLUME_TTL_DAYS', 30) * 24 * 60,
  });
  // Last line of defence: one bad request must never take down every user's terminals.
  process.on('unhandledRejection', (error) => console.error('[runtime] unhandled rejection', error));
  process.on('uncaughtException', (error) => console.error('[runtime] uncaught exception', error));
  await manager.init();
  setInterval(() => manager.sweep().catch((error) => console.error('[runtime] sweep', error)), 60_000);

  const port = Number(process.env.PORT ?? 7070);
  createServer(manager, (id) => createSandboxOps(provider, id), provider).listen(port, () =>
    console.log(`[runtime] listening on :${port}`),
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
