import { chmodSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';

/**
 * A Docker API proxy in front of the sandbox daemon. The runtime service only gets this socket, so a bug in it
 * cannot ask the daemon for a privileged container, a host bind mount, another runtime or any endpoint the
 * sandbox provider never uses. For the Kata daemon that socket would otherwise be root on the host.
 */
export interface GuardPolicy {
  /** The only image sandboxes may run. */
  image: string;

  /** Required `HostConfig.Runtime` (e.g. `kata`); undefined = the daemon's default must be used. */
  runtime?: string;
}

const MAX_BODY_BYTES = 1024 * 1024;
const SANDBOX_NAME = /^bolt-sb-[a-z0-9-]+$/;
const ID = '[A-Za-z0-9_.-]+';

type Check = (body: any, url: URL, policy: GuardPolicy) => string | undefined;

const ROUTES: { method: string; path: RegExp; check?: Check; upgrade?: boolean }[] = [
  { method: 'GET', path: /^\/_ping$/ },
  { method: 'HEAD', path: /^\/_ping$/ },
  { method: 'GET', path: /^\/version$/ },
  { method: 'GET', path: /^\/containers\/json$/ },
  { method: 'GET', path: new RegExp(`^/containers/${ID}/json$`) },
  { method: 'POST', path: /^\/containers\/create$/, check: checkContainer },
  { method: 'POST', path: new RegExp(`^/containers/${ID}/(start|stop)$`) },
  { method: 'DELETE', path: new RegExp(`^/containers/${ID}$`) },
  { method: 'POST', path: new RegExp(`^/containers/${ID}/exec$`), check: checkExec },
  { method: 'POST', path: new RegExp(`^/exec/${ID}/start$`), upgrade: true },
  { method: 'POST', path: new RegExp(`^/exec/${ID}/resize$`) },
  { method: 'GET', path: new RegExp(`^/exec/${ID}/json$`) },
  { method: 'POST', path: /^\/networks\/create$/, check: checkNetwork },
  { method: 'DELETE', path: new RegExp(`^/networks/${ID}$`) },
  { method: 'GET', path: new RegExp(`^/volumes/${ID}$`) },
  { method: 'DELETE', path: new RegExp(`^/volumes/${ID}$`) },
  { method: 'GET', path: /^\/images\/.+\/json$/ },
];

const isHost = (mode: unknown) => typeof mode === 'string' && (mode === 'host' || mode.startsWith('container:'));
const empty = (value: unknown) => value === undefined || value === null || (Array.isArray(value) && !value.length);

function checkContainer(body: any, url: URL, policy: GuardPolicy): string | undefined {
  const host = body?.HostConfig ?? {};

  if (!SANDBOX_NAME.test(url.searchParams.get('name') ?? '')) {
    return 'container name must be bolt-sb-*';
  }

  if (body?.Image !== policy.image) {
    return `image must be ${policy.image}`;
  }

  if ((host.Runtime || undefined) !== policy.runtime) {
    return `runtime must be ${policy.runtime ?? 'the daemon default'}`;
  }

  if (host.Privileged) {
    return 'privileged containers are not allowed';
  }

  for (const key of ['Binds', 'Devices', 'DeviceRequests', 'DeviceCgroupRules', 'CapAdd', 'VolumesFrom', 'Links']) {
    if (!empty(host[key])) {
      return `${key} is not allowed`;
    }
  }

  for (const key of ['PortBindings', 'Sysctls', 'ExtraHosts']) {
    if (host[key] && Object.keys(host[key]).length) {
      return `${key} is not allowed`;
    }
  }

  for (const key of ['PidMode', 'IpcMode', 'UTSMode', 'UsernsMode', 'CgroupnsMode']) {
    if (isHost(host[key])) {
      return `${key}=${host[key]} is not allowed`;
    }
  }

  if (!SANDBOX_NAME.test(host.NetworkMode ?? '')) {
    return 'network must be bolt-sb-*';
  }

  if ((host.SecurityOpt ?? []).some((opt: string) => opt !== 'no-new-privileges')) {
    return 'only the no-new-privileges security option is allowed';
  }

  if ((host.Mounts ?? []).some((m: any) => m?.Type !== 'volume' || !SANDBOX_NAME.test(m?.Source ?? ''))) {
    return 'only bolt-sb-* volumes may be mounted';
  }

  return undefined;
}

function checkExec(body: any): string | undefined {
  return body?.Privileged ? 'privileged exec is not allowed' : undefined;
}

function checkNetwork(body: any): string | undefined {
  if (!SANDBOX_NAME.test(body?.Name ?? '')) {
    return 'network name must be bolt-sb-*';
  }

  const plain = (body?.Driver ?? 'bridge') === 'bridge' && !Object.keys(body?.Options ?? {}).length;

  return plain ? undefined : 'only plain bridge networks are allowed';
}

/** Strips the optional API version prefix (`/v1.47/containers/json` → `/containers/json`). */
const routeOf = (req: http.IncomingMessage) => {
  const url = new URL(req.url ?? '/', 'http://docker');
  url.pathname = url.pathname.replace(/^\/v\d+\.\d+(?=\/)/, '');

  return { url, route: ROUTES.find((r) => r.method === req.method && r.path.test(url.pathname)) };
};

const deny = (res: http.ServerResponse, message: string) => {
  res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ message: `bolt guard: ${message}` }));
};

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;

      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();

        return;
      }

      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createGuard(upstreamSocket: string, policy: GuardPolicy) {
  const forward = (req: http.IncomingMessage, body?: Buffer) =>
    http.request({
      socketPath: upstreamSocket,
      method: req.method,
      path: req.url,
      headers: body ? { ...req.headers, 'content-length': String(body.length) } : req.headers,
    });

  const server = http.createServer(async (req, res) => {
    const { url, route } = routeOf(req);

    if (!route || route.upgrade) {
      req.resume();
      return deny(res, `${req.method} ${url.pathname} is not allowed`);
    }

    let body: Buffer | undefined;

    if (route.check) {
      try {
        body = await readBody(req);

        const problem = route.check(body.length ? JSON.parse(body.toString('utf8')) : {}, url, policy);

        if (problem) {
          return deny(res, problem);
        }
      } catch (error) {
        return deny(res, (error as Error).message);
      }
    }

    const upstream = forward(req, body);
    upstream.on('response', (response) => {
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));

    if (body) {
      upstream.end(body);
    } else {
      req.pipe(upstream);
    }
  });

  // `docker exec` attaches by upgrading the connection to a raw stream.
  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const { route } = routeOf(req);

    if (!route?.upgrade) {
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
      return;
    }

    // Validated: from here on it is a byte stream, so relay it raw. Node's parser hands the sized request body
    // (exec start options) to `req`, not to the socket; send it before the stream. Hold client bytes meanwhile.
    socket.pause();

    let upstream: net.Socket | undefined;

    readBody(req).then(
      (body) => {
        upstream = net.connect(upstreamSocket, () => {
          const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];

          for (let i = 0; i < req.rawHeaders.length; i += 2) {
            lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
          }

          upstream!.write(`${lines.join('\r\n')}\r\n\r\n`);
          upstream!.write(body);
          upstream!.write(head);
          socket.pipe(upstream!).pipe(socket);
        });
        upstream.on('error', () => socket.destroy());
      },
      () => socket.destroy(),
    );
    socket.on('error', () => upstream?.destroy());
  });

  return server;
}

export function listenGuard(server: http.Server, socketPath: string) {
  rmSync(socketPath, { force: true });

  return new Promise<void>((resolve) =>
    server.listen(socketPath, () => {
      // Only the runtime service (same uid in the shared volume) may talk to it.
      chmodSync(socketPath, 0o600);
      resolve();
    }),
  );
}

async function main() {
  const upstream = process.env.GUARD_UPSTREAM_SOCKET;
  const listen = process.env.GUARD_LISTEN_SOCKET;

  if (!upstream || !listen) {
    throw new Error('GUARD_UPSTREAM_SOCKET and GUARD_LISTEN_SOCKET are required');
  }

  const policy: GuardPolicy = {
    image: process.env.RUNTIME_IMAGE ?? 'bolt-sandbox:latest',
    runtime: process.env.RUNTIME_OCI_RUNTIME || undefined,
  };
  await listenGuard(createGuard(upstream, policy), listen);
  console.log(`[guard] ${listen} → ${upstream} (image ${policy.image}, runtime ${policy.runtime ?? 'default'})`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error('[guard]', error);
    process.exit(1);
  });
}
