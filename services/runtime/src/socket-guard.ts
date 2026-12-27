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
const HELPER_NAME = /^bolt-sb-([a-z0-9-]+)-git$/;
const ID = '[A-Za-z0-9_.-]+';

type Check = (body: any, url: URL, policy: GuardPolicy) => string | undefined;
type Route = {
  method: string;
  path: RegExp;
  check?: Check;

  /** The exact `Upgrade` header value the route accepts. */
  upgrade?: string;
  stream?: boolean;

  /** Docker reads the name from the query; dockerode also echoes it as a top-level `name` in the body, which the daemon ignores. */
  queryName?: boolean;
};

const ROUTES: Route[] = [
  { method: 'GET', path: /^\/_ping$/ },
  { method: 'HEAD', path: /^\/_ping$/ },
  { method: 'GET', path: /^\/version$/ },
  { method: 'GET', path: /^\/containers\/json$/ },
  { method: 'GET', path: new RegExp(`^/containers/${ID}/json$`) },
  { method: 'POST', path: /^\/containers\/create$/, check: checkContainer, queryName: true },
  { method: 'POST', path: new RegExp(`^/containers/${ID}/(start|stop)$`) },
  { method: 'DELETE', path: new RegExp(`^/containers/${ID}$`) },
  { method: 'POST', path: new RegExp(`^/containers/${ID}/exec$`), check: checkExec },
  { method: 'POST', path: new RegExp(`^/exec/${ID}/start$`), upgrade: 'tcp' },
  { method: 'POST', path: new RegExp(`^/exec/${ID}/resize$`) },
  { method: 'GET', path: new RegExp(`^/exec/${ID}/json$`) },
  { method: 'POST', path: /^\/networks\/create$/, check: (body) => checkNetwork(body, SANDBOX_NAME) },
  { method: 'DELETE', path: new RegExp(`^/networks/${ID}$`) },
  { method: 'GET', path: new RegExp(`^/volumes/${ID}$`) },
  { method: 'DELETE', path: new RegExp(`^/volumes/${ID}$`) },
  { method: 'GET', path: /^\/images\/.+\/json$/ },
];

/*
 * The daemon decodes JSON keys case-insensitively (Go's encoding/json), so `privileged` or `binds` would reach the
 * daemon as `Privileged`/`Binds` while a check on the exact spelling saw nothing. So: any key that folds to a field
 * checked here must be spelled exactly (`checkKeys`), and non-ASCII keys are refused (Go also folds `ſ` to `s`);
 * Labels and EndpointsConfig are maps of user-chosen names and exempt from the spelling rule.
 * Separately, JSON.parse keeps the last of two equal keys but Go merges both into the same struct or map, so the
 * raw text is scanned first and an object with two keys that fold alike, at any depth and in any map, is refused
 * (`duplicateKey`).
 */
const CHECKED_KEYS = [
  'HostConfig', 'Image', 'Privileged', 'Binds', 'Devices', 'DeviceRequests', 'DeviceCgroupRules', 'CapAdd',
  'VolumesFrom', 'Links', 'PortBindings', 'Sysctls', 'ExtraHosts', 'PidMode', 'IpcMode', 'UTSMode', 'UsernsMode',
  'CgroupnsMode', 'Runtime', 'SecurityOpt', 'NetworkMode', 'Mounts', 'Type', 'Source', 'VolumeOptions',
  'BindOptions', 'TmpfsOptions', 'DriverConfig', 'NoCopy', 'Name', 'Driver', 'Options', 'Container',
  'NetworkingConfig', 'EndpointsConfig', 'Labels',
];

/** The body without its top-level `name` (exact spelling only: `NAME`/`Name` still meet `checkKeys`). */
function withoutQueryName(body: unknown): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }

  const { name: _name, ...rest } = body as Record<string, unknown>;

  return rest;
}

const CANONICAL = new Map(CHECKED_KEYS.map((key) => [key.toLowerCase(), key]));
const OPAQUE_MAPS = new Set(['Labels', 'EndpointsConfig']);

/** The first key repeated (compared case-folded) within one object of the JSON `text`, if any. */
export function duplicateKey(text: string): string | undefined {
  let i = 0;
  const fail = () => {
    throw new Error('invalid JSON');
  };
  const skip = () => {
    while (i < text.length && ' \t\n\r'.includes(text[i])) {
      i++;
    }
  };
  const string = (): string => {
    const start = i++;

    while (text[i] !== '"') {
      if (i >= text.length) {
        fail();
      }

      i += text[i] === '\\' ? 2 : 1;
    }

    return JSON.parse(text.slice(start, ++i));
  };
  const value = (): string | undefined => {
    skip();

    if (text[i] === '"') {
      string();

      return undefined;
    }

    if (text[i] !== '{' && text[i] !== '[') {
      while (i < text.length && !',]} \t\n\r'.includes(text[i])) {
        i++;
      }

      return undefined;
    }

    const object = text[i++] === '{';
    const close = object ? '}' : ']';
    const seen = new Set<string>();
    skip();

    if (text[i] === close) {
      i++;

      return undefined;
    }

    for (;;) {
      if (object) {
        skip();

        if (text[i] !== '"') {
          fail();
        }

        const key = string();

        if (seen.has(key.toLowerCase())) {
          return key;
        }

        seen.add(key.toLowerCase());
        skip();

        if (text[i++] !== ':') {
          fail();
        }
      }

      const found = value();

      if (found) {
        return found;
      }

      skip();

      if (text[i] === ',') {
        i++;
      } else if (text[i++] !== close) {
        fail();
      } else {
        return undefined;
      }
    }
  };

  return value();
}

export function checkKeys(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return value.map(checkKeys).find(Boolean);
  }

  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const folded = new Set<string>();

  for (const [key, child] of Object.entries(value)) {
    const lower = key.toLowerCase();

    if (/[^\x00-\x7f]/.test(key) || folded.has(lower)) {
      return `key ${JSON.stringify(key)} is not allowed`;
    }

    folded.add(lower);

    if (CANONICAL.has(lower) && CANONICAL.get(lower) !== key) {
      return `key ${key} must be spelled ${CANONICAL.get(lower)}`;
    }

    const problem = OPAQUE_MAPS.has(key) ? undefined : checkKeys(child);

    if (problem) {
      return problem;
    }
  }

  return undefined;
}

/** A volume mount must be a plain named volume: no driver options (a `local` volume can bind any host path). */
function mountProblem(m: any, allowed: (source: string) => boolean): string | undefined {
  if (m?.Type !== 'volume' || !allowed(m?.Source ?? '')) {
    return 'only the container\'s own named volumes may be mounted';
  }

  const extra = Object.keys(m.VolumeOptions ?? {}).some((key) => key !== 'NoCopy' && key !== 'Labels');

  return extra || m.BindOptions != null || m.TmpfsOptions != null ? 'volume mounts take no driver or bind options' : undefined;
}

/**
 * `NetworkingConfig.EndpointsConfig` attaches the container to every network it names (API 1.44+), and the daemon
 * takes an endpoint's own `NetworkID` over the name it is listed under: so the settings must be empty.
 */
function endpointsProblem(body: any, allowed: string[]): string | undefined {
  const plain = (settings: unknown) =>
    settings == null || (typeof settings === 'object' && !Array.isArray(settings) && !Object.keys(settings).length);

  return Object.entries(body?.NetworkingConfig?.EndpointsConfig ?? {}).every(
    ([name, settings]) => allowed.includes(name) && plain(settings),
  )
    ? undefined
    : 'the container may only join its own network, without endpoint settings';
}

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

  /*
   * Every sandbox container gets the network and the volume of its own id, the names the provider derives
   * (`bolt-sb-<id>`, `bolt-sb-<id>-home`); a git helper (`bolt-sb-<id>-git`) gets those of its sandbox, and
   * exactly that volume. So no name can join another sandbox's network or mount its files.
   */
  const name = url.searchParams.get('name') ?? '';
  const helperOf = HELPER_NAME.exec(name)?.[1];
  const own = helperOf ? `bolt-sb-${helperOf}` : name;
  const mounts: any[] = host.Mounts ?? [];

  if (host.NetworkMode !== own) {
    return `network must be ${own}`;
  }

  if (helperOf && mounts.length !== 1) {
    return `a git helper mounts exactly ${own}-home`;
  }

  return (
    mounts.map((m: any) => mountProblem(m, (source) => source === `${own}-home`)).find(Boolean) ??
    endpointsProblem(body, [own])
  );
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
  const mountsProblem = (source: string) => mounts.map((m) => mountProblem(m, (s) => s === source)).find(Boolean);

  if (name === EDGE) {
    if (image !== EDGE_IMAGE) {
      return `image must be ${EDGE_IMAGE}`;
    }

    if (host.NetworkMode && host.NetworkMode !== 'default') {
      return 'the edge uses the default network';
    }

    return mounts.length ? 'the edge mounts nothing' : endpointsProblem(body, ['default']);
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

  return (
    mountsProblem(app ? `bolt-app-${app}-data` : `bolt-db-${db}-data`) ??
    endpointsProblem(body, [`bolt-app-${app ?? db}`])
  );
}

function checkDeployBuild(_body: any, url: URL): string | undefined {
  const tags = url.searchParams.getAll('t');

  if (tags.length !== 1 || !(APP_IMAGE.test(tags[0]) || tags[0] === EDGE_IMAGE)) {
    return 'build tag must be bolt-app-*:<n>';
  }

  if (url.searchParams.getAll('networkmode').some((mode) => mode && mode !== 'default')) {
    return 'build networkmode is not allowed';
  }

  for (const key of ['extrahosts', 'remote']) {
    if (url.searchParams.getAll(key).some(Boolean)) {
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
  { method: 'POST', path: /^\/containers\/create$/, check: checkDeployContainer, queryName: true },
  { method: 'POST', path: new RegExp(`^/containers/${ID}/(start|stop)$`) },
  { method: 'POST', path: new RegExp(`^/containers/${ID}/rename$`), check: checkRename, queryName: true },
  { method: 'DELETE', path: new RegExp(`^/containers/${ID}$`) },
  { method: 'POST', path: new RegExp(`^/containers/${ID}/exec$`), check: checkExec },
  { method: 'POST', path: new RegExp(`^/exec/${ID}/start$`), upgrade: 'tcp' },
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
  { method: 'POST', path: /^\/session$/, upgrade: 'h2c' },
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

const FORM = /^(application\/x-www-form-urlencoded|multipart\/)/;
const TAR = /^application\/(x-)?tar$/;

/** moby reads build options from `r.Form`, which includes a form-encoded body and wins over the query. */
function contentTypeProblem(req: http.IncomingMessage, route: Route): string | undefined {
  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();

  if (FORM.test(type)) {
    return 'form-encoded bodies are not allowed';
  }

  return route.stream && type && !TAR.test(type) ? 'a build context must be a tar' : undefined;
}

const log = (req: http.IncomingMessage, reason: string) =>
  console.warn('[guard] denied', req.method, (req.url ?? '').split('?')[0], reason);

const deny = (req: http.IncomingMessage, res: http.ServerResponse, message: string) => {
  log(req, message);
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

/**
 * Node < 24 does not parse the body of an upgrade request: it stays on the socket (`head`, then later packets) and
 * `req` ends empty. Newer Node hands it to `req`. Asked once, of this Node, with a request to ourselves.
 */
let upgradeBodyParsed: Promise<boolean> | undefined;

function nodeParsesUpgradeBody(): Promise<boolean> {
  upgradeBodyParsed ??= new Promise<boolean>((resolve, reject) => {
    const probe = http.createServer();
    probe.on('upgrade', (req: http.IncomingMessage, socket: Duplex) => {
      let seen = false;
      const done = () => {
        clearTimeout(timer);
        socket.destroy();
        probe.close();
        resolve(seen);
      };
      // ponytail: every Node tried ends `req` at once; the timer only keeps a Node that does not from hanging upgrades.
      const timer = setTimeout(done, 2000);
      req.on('data', () => (seen = true));
      req.on('end', done);
    });
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const client = net.connect((probe.address() as net.AddressInfo).port, '127.0.0.1');
      client.on('error', () => undefined);
      client.write(
        'POST / HTTP/1.1\r\nHost: probe\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 1\r\n\r\nx',
      );
    });
  });

  return upgradeBodyParsed;
}

/**
 * Reads a request body Node left on the raw socket: `Content-Length` bytes, or strictly framed chunks (no
 * extensions, no trailers). `rest` is whatever followed the body. The socket is paused again before this settles.
 */
export function readRawBody(
  headers: http.IncomingHttpHeaders,
  socket: Duplex,
  head: Buffer,
): Promise<{ body: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    const encoding = headers['transfer-encoding'];
    const length = headers['content-length'];
    let buffered = head;
    let settled = false;

    // The body once `buffered` holds all of it, undefined while more is needed; throws on framing it will not relay.
    const parse = (): { body: Buffer; rest: Buffer } | undefined => {
      if (encoding === undefined) {
        if (length !== undefined && !/^\d{1,7}$/.test(length)) {
          throw new Error('bad Content-Length');
        }

        const size = Number(length ?? 0);

        if (size > MAX_BODY_BYTES) {
          throw new Error('request body too large');
        }

        return buffered.length < size ? undefined : { body: buffered.subarray(0, size), rest: buffered.subarray(size) };
      }

      if (length !== undefined || encoding.trim().toLowerCase() !== 'chunked') {
        throw new Error('unsupported body framing');
      }

      const chunks: Buffer[] = [];
      let total = 0;

      for (let at = 0; ;) {
        const eol = buffered.indexOf('\r\n', at);
        const line = buffered.subarray(at, eol === -1 ? buffered.length : eol).toString('latin1');

        if (eol === -1 ? line.length > 6 : !/^[0-9a-f]{1,6}$/i.test(line)) {
          throw new Error('bad chunk size');
        }

        if (eol === -1) {
          return undefined;
        }

        const size = parseInt(line, 16);
        const data = eol + 2;
        total += size;

        if (total > MAX_BODY_BYTES) {
          throw new Error('request body too large');
        }

        if (buffered.length < data + size + 2) {
          return undefined;
        }

        // After the last (empty) chunk this is the end of the body: a trailer would start here instead.
        if (buffered[data + size] !== 13 || buffered[data + size + 1] !== 10) {
          throw new Error('bad chunk end');
        }

        if (size === 0) {
          return { body: Buffer.concat(chunks), rest: buffered.subarray(data + 2) };
        }

        chunks.push(buffered.subarray(data, data + size));
        at = data + size + 2;
      }
    };

    const settle = (outcome: () => void) => {
      settled = true;
      socket.pause();
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
      outcome();
    };
    const step = () => {
      try {
        const done = parse();

        if (done) {
          settle(() => resolve(done));
        }
      } catch (error) {
        settle(() => reject(error as Error));
      }
    };
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      step();
    };
    const onEnd = () => settle(() => reject(new Error('the request body ended early')));

    step();

    if (!settled) {
      socket.on('data', onData);
      socket.on('end', onEnd);
      socket.on('close', onEnd);
      socket.resume();
    }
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
      return deny(req, res, `${req.method} ${url.pathname} is not allowed`);
    }

    const typeProblem = contentTypeProblem(req, route);

    if (typeProblem) {
      req.resume();
      return deny(req, res, typeProblem);
    }

    let body: Buffer | undefined;

    if (route.stream) {
      const problem = route.check?.({}, url, policy);

      if (problem) {
        req.resume();
        return deny(req, res, problem);
      }
    } else if (route.check) {
      try {
        body = await readBody(req);

        const text = body.toString('utf8');
        const repeated = body.length ? duplicateKey(text) : undefined;
        const parsed = body.length ? JSON.parse(text) : {};
        const keys = route.queryName ? withoutQueryName(parsed) : parsed;

        const problem =
          (repeated && `key ${JSON.stringify(repeated)} is repeated`) ||
          checkKeys(keys) ||
          route.check(parsed, url, policy);

        if (problem) {
          return deny(req, res, problem);
        }
      } catch (error) {
        return deny(req, res, (error as Error).message);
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

  // `docker exec` and the build session attach by upgrading the connection to a raw stream.
  server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    const { url, route } = routeOf(req, policy);
    const refuse = (reason: string) => {
      log(req, reason);
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    };

    if (!route?.upgrade) {
      return refuse(`${req.method} ${url.pathname} is not allowed`);
    }

    if (String(req.headers.upgrade).trim().toLowerCase() !== route.upgrade) {
      return refuse(`Upgrade must be ${route.upgrade}`);
    }

    const typeProblem = contentTypeProblem(req, route);

    if (typeProblem) {
      return refuse(typeProblem);
    }

    // Validated, but only the daemon's 101 makes this a byte stream. Until then every client byte (including
    // what follows the body, which may hold a pipelined request) is held back: relaying after any other answer
    // would let the client talk to the daemon unchecked. The request body (exec start options) is sent first,
    // read from wherever this Node puts it.
    socket.pause();

    let upstream: net.Socket | undefined;

    const read = nodeParsesUpgradeBody().then((parsed) =>
      parsed ? readBody(req).then((body) => ({ body, rest: head })) : readRawBody(req.headers, socket, head),
    );

    read.then(
      ({ body, rest }) => {
        const daemon = net.connect(upstreamSocket, () => {
          const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];

          // The body was de-chunked by Node's parser: send it sized, never with the client's own framing.
          for (let i = 0; i < req.rawHeaders.length; i += 2) {
            if (!/^(transfer-encoding|content-length)$/i.test(req.rawHeaders[i])) {
              lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
            }
          }

          lines.push(`Content-Length: ${body.length}`);
          daemon.write(`${lines.join('\r\n')}\r\n\r\n`);
          daemon.write(body);
        });
        upstream = daemon;

        let answer = Buffer.alloc(0);
        let settled = false; // the client socket now ends on its own: the daemon's close must not destroy it
        const onData = (chunk: Buffer) => {
          answer = Buffer.concat([answer, chunk]);
          const eol = answer.indexOf('\r\n');

          if (eol === -1 && answer.length < 8192) {
            return;
          }

          daemon.off('data', onData);

          if (eol !== -1 && /^HTTP\/1\.1 101( |$)/.test(answer.subarray(0, eol).toString('latin1'))) {
            settled = true;
            socket.write(answer);
            daemon.write(rest);
            socket.pipe(daemon);
            daemon.pipe(socket);

            return;
          }

          // ponytail: whatever of the refusal arrived with its first packet; the connection ends either way.
          log(req, 'the daemon did not upgrade the connection');
          settled = true;
          socket.end(eol === -1 ? undefined : answer);
          socket.resume();
          daemon.destroy();
        };
        daemon.on('data', onData);
        daemon.on('error', () => socket.destroy());
        // Once settled, end (not destroy) the client socket so queued output is delivered, and keep reading it:
        // after the pipe unpipes a paused socket would never see the client's EOF or close, and would leak.
        daemon.on('close', () => {
          if (settled) {
            socket.end();
            socket.resume();
          } else {
            socket.destroy();
          }
        });
      },
      (error: Error) => {
        log(req, error.message);
        socket.destroy();
      },
    );
    socket.on('error', () => upstream?.destroy());
    socket.on('close', () => upstream?.destroy());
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
