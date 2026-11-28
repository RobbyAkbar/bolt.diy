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

async function body(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];

  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks);
}

const json = async (req: http.IncomingMessage) => JSON.parse((await body(req)).toString('utf8') || '{}');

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

export function createServer(manager: Manager, opsFor: (id: string) => SandboxOps, provider: Pick<SandboxProvider, 'exec'>) {
  const wss = new WebSocketServer({ noServer: true });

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
        await ops.writeFile(path, new Uint8Array(await body(req)));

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
    const session = await provider.exec(id, argv, { tty, stdin: true, ...(cols && rows ? { cols, rows } : {}) });
    let exited = false;

    session.onData((chunk) => socket.readyState === socket.OPEN && socket.send(Buffer.from(chunk).toString('utf8')));
    socket.on('message', (data, isBinary) => {
      manager.touch(id);

      const text = data.toString();

      if (isBinary || !text.startsWith(CONTROL)) {
        return session.write(text);
      }

      const control = JSON.parse(text.slice(1));

      if (control.type === 'resize') {
        void session.resize(control.cols, control.rows);
      } else if (control.type === 'kill') {
        void session.kill();
      }
    });
    // A client that goes away must not leave the process running.
    socket.on('close', () => exited || void session.kill());

    const code = await session.exit;
    exited = true;

    if (socket.readyState === socket.OPEN) {
      socket.send(CONTROL + JSON.stringify({ type: 'exit', code }));
      socket.close(1000);
    }
  }

  function onEvents(socket: WebSocket, id: string) {
    const ops = opsFor(id);
    const push = (message: unknown) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(message));
    const stopWatch = ops.watch((events) => push({ type: 'watch', events }));
    const stopPorts = ops.watchPorts((port, state) => push({ type: 'port', port, state }));
    socket.on('close', () => {
      stopWatch();
      stopPorts();
    });
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://runtime');

    try {
      const { id, rest } = sandboxOf(req, url);

      if (rest !== '/exec' && rest !== '/events') {
        throw new HttpError(404, 'Not found');
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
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
