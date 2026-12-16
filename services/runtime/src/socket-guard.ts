import { chmodSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { DATABASE_IMAGES, EDGE_IMAGE } from './deploy-target.js';

/**
 * A Docker API proxy in front of the sandbox daemon. The runtime service only gets this socket, so a bug in it
 * cannot ask the daemon for a privileged container, a host bind mount, another runtime or any endpoint the
 * sandbox provider never uses. For the Kata daemon that socket would otherwise be root on the host.
 */
export interface GuardPolicy {
  /** `sandbox`: the Kata/runc sandbox daemon. `deploy`: the deploy daemon (app builds, databases, the edge). */
  mode: 'sandbox' | 'deploy';

  /** The only image sandboxes may run. */
  image: string;

  /** Required `HostConfig.Runtime` (e.g. `kata`); undefined = the daemon's default must be used. */
  runtime?: string;
}

const MAX_BODY_BYTES = 1024 * 1024;
const SANDBOX_NAME = /^bolt-sb-[a-z0-9-]+$/;
const ID = '[A-Za-z0-9_.-]+';

type Check = (body: any, url: URL, policy: GuardPolicy) => string | undefined;
type Route = { method: string; path: RegExp; check?: Check; upgrade?: boolean; stream?: boolean };

const ROUTES: Route[] = [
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
  { method: 'POST', path: /^\/networks\/create$/, check: (body) => checkNetwork(body, SANDBOX_NAME) },
  { method: 'DELETE', path: new RegExp(`^/networks/${ID}$`) },
  { method: 'GET', path: new RegExp(`^/volumes/${ID}$`) },
  { method: 'DELETE', path: new RegExp(`^/volumes/${ID}$`) },
  { method: 'GET', path: /^\/images\/.+\/json$/ },
];

const isHost = (mode: unknown) => typeof mode === 'string' && (mode === 'host' || mode.startsWith('container:'));
const empty = (value: unknown) => value === undefined || value === null || (Array.isArray(value) && !value.length);

/** What neither daemon's containers may ask for, whatever their names or networks. */
function checkHostConfig(host: any): string | undefined {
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

  if ((host.SecurityOpt ?? []).some((opt: string) => opt !== 'no-new-privileges')) {
    return 'only the no-new-privileges security option is allowed';
  }

  return undefined;
}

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

  const problem = checkHostConfig(host);

  if (problem) {
    return problem;
  }

  if (!SANDBOX_NAME.test(host.NetworkMode ?? '')) {
    return 'network must be bolt-sb-*';
  }

  if ((host.Mounts ?? []).some((m: any) => m?.Type !== 'volume' || !SANDBOX_NAME.test(m?.Source ?? ''))) {
    return 'only bolt-sb-* volumes may be mounted';
  }

  return undefined;
}

function checkExec(body: any): string | undefined {
  return body?.Privileged ? 'privileged exec is not allowed' : undefined;
}

function checkNetwork(body: any, name = SANDBOX_NAME): string | undefined {
  if (!name.test(body?.Name ?? '')) {
    return `network name must match ${name}`;
  }

  const plain = (body?.Driver ?? 'bridge') === 'bridge' && !Object.keys(body?.Options ?? {}).length;

  return plain ? undefined : 'only plain bridge networks are allowed';
}

const APP_NETWORK = /^bolt-app-[a-z0-9-]+$/;
const APP_IMAGE = /^bolt-app-[a-z0-9-]+:\d+$/;
const APP_CONTAINER = /^bolt-app-([a-z0-9-]+)-\d+$/;
const DB_CONTAINER = /^bolt-db-([a-z0-9-]+)$/;
const DEPLOY_VOLUME = /^bolt-(app|db)-[a-z0-9-]+-data$/;
const ACTIVE_NAME = /^bolt-app-[a-z0-9-]+\.\d+$/;
const EDGE = 'bolt-apps-edge';

/** App containers (`bolt-app-<n>-<ts>`), their database (`bolt-db-<n>`) and the edge: nothing else runs on the deploy daemon. */
function checkDeployContainer(body: any, url: URL): string | undefined {
  const host = body?.HostConfig ?? {};
  const name = url.searchParams.get('name') ?? '';
  const image = body?.Image;
  const problem = checkHostConfig(host);

  if (problem) {
    return problem;
  }

  if (host.Runtime) {
    return 'a runtime is not allowed';
  }

  const mounts: any[] = host.Mounts ?? [];
  const onlyVolume = (source: string) => mounts.every((m) => m?.Type === 'volume' && m?.Source === source);

  if (name === EDGE) {
    if (image !== EDGE_IMAGE) {
      return `image must be ${EDGE_IMAGE}`;
    }

    if (host.NetworkMode && host.NetworkMode !== 'default') {
      return 'the edge uses the default network';
    }

    return mounts.length ? 'the edge mounts nothing' : undefined;
  }

  const app = APP_CONTAINER.exec(name)?.[1];
  const db = DB_CONTAINER.exec(name)?.[1];

  if (!app && !db) {
    return 'container name must be bolt-app-*, bolt-db-* or bolt-apps-edge';
  }

  if (app ? !APP_IMAGE.test(image ?? '') : !DATABASE_IMAGES.includes(image)) {
    return app ? 'image must be bolt-app-*:<n>' : 'image must be a managed database image';
  }

  if (host.NetworkMode !== `bolt-app-${app ?? db}`) {
    return `network must be bolt-app-${app ?? db}`;
  }

  return onlyVolume(app ? `bolt-app-${app}-data` : `bolt-db-${db}-data`)
    ? undefined
    : `only the bolt-${app ? 'app' : 'db'}-${app ?? db}-data volume may be mounted`;
}

function checkDeployBuild(_body: any, url: URL): string | undefined {
  const tags = url.searchParams.getAll('t');

  if (tags.length !== 1 || !(APP_IMAGE.test(tags[0]) || tags[0] === EDGE_IMAGE)) {
    return 'build tag must be bolt-app-*:<n>';
  }

  const mode = url.searchParams.get('networkmode');

  if (mode && mode !== 'default') {
    return 'build networkmode is not allowed';
  }

  for (const key of ['extrahosts', 'remote']) {
    if (url.searchParams.get(key)) {
      return `build ${key} is not allowed`;
    }
  }

  return undefined;
}

function checkDeployPull(_body: any, url: URL): string | undefined {
  const image = `${url.searchParams.get('fromImage')}:${url.searchParams.get('tag') ?? 'latest'}`;

  return DATABASE_IMAGES.includes(image) ? undefined : `${image} is not a managed database image`;
}

const checkConnect = (body: any) => (body?.Container === EDGE ? undefined : 'only the edge may join app networks');

const checkRename = (_body: any, url: URL) =>
  ACTIVE_NAME.test(url.searchParams.get('name') ?? '') ? undefined : 'rename target must be bolt-app-*.<port>';

const DEPLOY_ROUTES: Route[] = [
  { method: 'GET', path: /^\/_ping$/ },
  { method: 'HEAD', path: /^\/_ping$/ },
  { method: 'GET', path: /^\/version$/ },
  { method: 'GET', path: /^\/containers\/json$/ },
  { method: 'GET', path: new RegExp(`^/containers/${ID}/(json|logs)$`) },
  { method: 'POST', path: /^\/containers\/create$/, check: checkDeployContainer },
  { method: 'POST', path: new RegExp(`^/containers/${ID}/(start|stop)$`) },
  { method: 'POST', path: new RegExp(`^/containers/${ID}/rename$`), check: checkRename },
  { method: 'DELETE', path: new RegExp(`^/containers/${ID}$`) },
  { method: 'POST', path: new RegExp(`^/containers/${ID}/exec$`), check: checkExec },
  { method: 'POST', path: new RegExp(`^/exec/${ID}/start$`), upgrade: true },
  { method: 'GET', path: new RegExp(`^/exec/${ID}/json$`) },
  { method: 'GET', path: /^\/networks$/ },
  { method: 'GET', path: new RegExp(`^/networks/${ID}$`) },
  { method: 'DELETE', path: new RegExp(`^/networks/${ID}$`) },
  { method: 'POST', path: /^\/networks\/create$/, check: (body) => checkNetwork(body, APP_NETWORK) },
  { method: 'POST', path: new RegExp(`^/networks/${ID}/(connect|disconnect)$`), check: checkConnect },
  { method: 'GET', path: /^\/images\/json$/ },
  { method: 'GET', path: /^\/images\/.+\/json$/ },
  { method: 'DELETE', path: /^\/images\/bolt-app-[^/]+$/ },
  { method: 'POST', path: /^\/images\/create$/, check: checkDeployPull },
  // The build context is a tar of any size: only the query is checked and the body is piped through.
  { method: 'POST', path: /^\/build$/, check: checkDeployBuild, stream: true },
  // The build session: the daemon calls back into the runtime over this upgraded connection.
  { method: 'POST', path: /^\/session$/, upgrade: true },
  { method: 'GET', path: new RegExp(`^/volumes/${ID}$`), check: checkVolume },
  { method: 'DELETE', path: new RegExp(`^/volumes/${ID}$`), check: checkVolume },
];

function checkVolume(_body: any, url: URL): string | undefined {
  return DEPLOY_VOLUME.test(url.pathname.split('/').pop() ?? '') ? undefined : 'only bolt-app-*/bolt-db-* data volumes';
}

/** Strips the optional API version prefix (`/v1.47/containers/json` → `/containers/json`). */
const routeOf = (req: http.IncomingMessage, policy: GuardPolicy) => {
  const url = new URL(req.url ?? '/', 'http://docker');
  url.pathname = url.pathname.replace(/^\/v\d+\.\d+(?=\/)/, '');

  return { url, route: (policy.mode === 'deploy' ? DEPLOY_ROUTES : ROUTES).find((r) => r.method === req.method && r.path.test(url.pathname)) };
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
    const { url, route } = routeOf(req, policy);

    if (!route || route.upgrade) {
      req.resume();
      return deny(res, `${req.method} ${url.pathname} is not allowed`);
    }

    let body: Buffer | undefined;

    if (route.stream) {
      const problem = route.check?.({}, url, policy);

      if (problem) {
        req.resume();
        return deny(res, problem);
      }
    } else if (route.check) {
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
    const { route } = routeOf(req, policy);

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

export function policyFromEnv(env: NodeJS.ProcessEnv): GuardPolicy {
  const mode = env.GUARD_MODE || 'sandbox';

  if (mode !== 'sandbox' && mode !== 'deploy') {
    throw new Error(`GUARD_MODE must be sandbox or deploy, not ${mode}`);
  }

  return { mode, image: env.RUNTIME_IMAGE ?? 'bolt-sandbox:latest', runtime: env.RUNTIME_OCI_RUNTIME || undefined };
}

async function main() {
  const upstream = process.env.GUARD_UPSTREAM_SOCKET;
  const listen = process.env.GUARD_LISTEN_SOCKET;

  if (!upstream || !listen) {
    throw new Error('GUARD_UPSTREAM_SOCKET and GUARD_LISTEN_SOCKET are required');
  }

  const policy = policyFromEnv(process.env);
  await listenGuard(createGuard(upstream, policy), listen);
  console.log(`[guard] ${listen} → ${upstream} (${policy.mode}, image ${policy.image}, runtime ${policy.runtime ?? 'default'})`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error('[guard]', error);
    process.exit(1);
  });
}
