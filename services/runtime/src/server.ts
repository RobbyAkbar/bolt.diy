import { randomBytes, timingSafeEqual } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';
import Docker from 'dockerode';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  decodeReturn,
  encodeReturn,
  hashState,
  identityHeaders,
  isNavigation,
  signApp,
  verifyApp,
} from './app-access.js';
import { DeployRequestError, createDeployService, type DeployService } from './deploy-service.js';
import { DeployTarget } from './deploy-target.js';
import { DockerProvider } from './docker-provider.js';
import { GitRequestError, GitStateError, gitLock, parseGitRequest, runGit } from './git-ops.js';
import { GitRemoteError, runRemote } from './git-remote.js';
import { feedBuildArgs, mirrorEnv, nugetEnv, proxyEnv, sandboxDns } from './egress-env.js';
import { allows, createAuthorize, MAX_RECHECK_FAILURES, type Authorize, type Grant } from './authorize.js';
import { CapacityError, NotFoundError, SandboxManager } from './manager.js';
import { installRunner } from './runner-install.js';
import { resolveProjectPath } from './parse.js';
import { parsePreviewHost, signToken, verifyToken, type PreviewClaims } from './preview.js';
import type { SandboxProvider } from './provider.js';
import { createSandboxOps, type SandboxOps } from './sandbox-ops.js';
import { parseTemplateInit, runTemplateInit } from './template-init.js';
import { createTemplateJobs } from './template-jobs.js';

type Manager = Pick<
  SandboxManager,
  'openById' | 'has' | 'info' | 'evicted' | 'touch' | 'stopById' | 'assign' | 'settle'
>;

export interface ServerOptions {
  proxySecret: string;

  /** Shared with the app (RAKIT_INTERNAL_SECRET); the only thing that opens /runtime/internal/*. */
  internalSecret: string;
  previewDomain: string;

  /** The bolt origin. Browsers always send Origin on WebSockets and writes; anything else is cross-site. */
  /** Pages allowed to write and open sockets (defaults to the app host the preview domain hangs off). */
  allowedOrigins: string[];
  now?: () => number;

  /** Asks the app what a user may do with a sandbox or a preview host; every request goes through it. */
  authorize: Authorize;

  /** How often an open exec/events socket re-asks `authorize` (default 60s). */
  recheckMs?: number;

  /** Deployed apps at `<name>.<appsDomain>`, for signed-in users; both unset means deploying is off. */
  appsDomain?: string;
  deploy?: Pick<DeployService, 'deploy' | 'list' | 'remove' | 'exists' | 'ownerOf' | 'connect'>;
}

const PREVIEW_HEADERS = {
  'cross-origin-resource-policy': 'cross-origin',
  'cross-origin-embedder-policy': 'credentialless',
};
const UPSTREAM_SOCKETS_PER_PREVIEW = 6;
const ERROR_REPORTER_PATH = '/__bolt/preview-errors.js';
const ERROR_REPORTER_TAG = `<script src="${ERROR_REPORTER_PATH}"></script>`;
const MAX_INJECT_BYTES = 5 * 1024 * 1024;
// Below the app's 10 s wait for the summary, so an abandoned `changes` never holds up the commit that follows.
const CHANGES_DEADLINE_MS = 6_000;
const CHANGES_WAIT_MS = 3_000;

/** Posts uncaught errors of the framed preview to bolt, like WebContainer's forwardPreviewErrors. */
const errorReporter = (boltOrigins: string[]) => `(() => {
  // postMessage drops a message whose target origin is not the parent's, so only the real embedder receives it.
  const send = (type, message, stack) => {
    for (const origin of ${JSON.stringify(boltOrigins)}) {
      try {
        parent.postMessage({ type: 'bolt-preview-error', kind: type, message: String(message), stack: stack || '',
          pathname: location.pathname, search: location.search, hash: location.hash }, origin);
      } catch {}
    }
  };
  addEventListener('error', (e) => send('PREVIEW_UNCAUGHT_EXCEPTION', e.message, e.error && e.error.stack));
  addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    send('PREVIEW_UNHANDLED_REJECTION', (r && r.message) || r, r && r.stack);
  });
})();
`;

/** Puts the reporter first in <head> so it sees errors from every later script. */
export function injectErrorReporter(html: string) {
  const head = /<head(\s[^>]*)?>/i.exec(html);

  return head
    ? html.slice(0, head.index + head[0].length) + ERROR_REPORTER_TAG + html.slice(head.index + head[0].length)
    : ERROR_REPORTER_TAG + html;
}

/** http.Agent pools sockets and calls socket-only methods; give a plain Duplex harmless versions of them. */
function asSocket(stream: Duplex) {
  const socket = stream as Duplex & Record<string, unknown>;

  for (const method of ['setKeepAlive', 'setNoDelay', 'setTimeout', 'ref', 'unref']) {
    if (typeof socket[method] !== 'function') {
      socket[method] = () => socket;
    }
  }

  return socket as unknown as import('node:net').Socket;
}

const TOKEN_TTL_MS = 60_000;
const COOKIE_TTL_MS = 12 * 60 * 60_000;
const COOKIE = 'bolt_preview';
// Token in the path (not the query): Preview.tsx builds URLs as `baseUrl + path`.
const AUTH_PREFIX = '/__bolt_auth/';

// The prefix keeps them host-only.
const APP_COOKIE = '__Host-rakit_app';
const APP_STATE_COOKIE = '__Host-rakit_app_state';
const APP_STATE_TTL_MS = 10 * 60_000;
const APP_AUTH_PREFIX = '/__rakit_auth/';
const APP_STATE = /^[0-9a-f]{32}$/;
const APP_GRANT_ROUTE = /^\/runtime\/app-grant\/([a-z0-9-]{3,40})\/([0-9a-f]{32})\/([\w-]{1,4096})$/;
const OWNER_TTL_MS = 5_000;
const MAX_OWNERS = 1_000;
const HANDSHAKE_MS = 10_000;

const SIGN_IN_FAILED =
  '<!doctype html><html lang="en"><title>Sign-in expired</title><p>This sign-in link is no longer valid.</p>' +
  '<p><a href="/">Open the app again</a></p></html>';

/** Reserved for this service, with any punctuation in place of the dashes. */
const IDENTITY_HEADER = /^x[^a-z0-9](auth|runtime|rakit)[^a-z0-9]/;
const HOP_HEADERS = new Set(['x-runtime-proxy-secret', 'x-auth-user']);

/** Caddy reaches the service over a Docker bridge (172.16.0.0/12); only that may skip the proxy secret. */
export function isDockerNetwork(address: string | undefined): boolean {
  const ip = address?.replace(/^::ffff:/, '') ?? '';
  const [a, b] = ip.split('.').map(Number);

  return a === 172 && b >= 16 && b <= 31;
}

const sameSecret = (given: unknown, expected: string) =>
  typeof given === 'string' &&
  given.length === expected.length &&
  timingSafeEqual(Buffer.from(given), Buffer.from(expected));

const cookieValue = (header: string | undefined, name: string) =>
  header
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);

const appCookie = (name: string, value: string, ttlMs: number) =>
  `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${ttlMs / 1000}`;

const cookiesWithout = (header: string | undefined, names: string[]) =>
  header
    ?.split(';')
    .map((c) => c.trim())
    .filter((c) => c && !names.some((name) => c.startsWith(`${name}=`)))
    .join('; ');

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

function requestUrl(req: http.IncomingMessage) {
  try {
    return new URL(req.url ?? '/', 'http://runtime');
  } catch {
    throw new HttpError(400, 'Invalid request target');
  }
}

const EVICTED = 'Workspace stopped: its user opened another workspace';
const SANDBOX_ID = /^[0-9a-f]{16}$/;
const WRITE_ROUTES = new Set(['PUT /fs', 'POST /fs/mkdir', 'POST /fs/rm', 'POST /deploy', 'DELETE ', 'POST /restored']);
const SANDBOX_ROUTE = /^\/runtime\/sandboxes\/([0-9a-z]+)(\/.*)?$/;
const DEPLOYMENT_ROUTE = /^\/runtime\/deployments\/([a-z0-9-]+)$/;
const CONTROL = '\u0000';

export interface ServerLimits {
  maxBodyBytes: number;
  maxSocketsPerSandbox: number;
}

const DEFAULT_LIMITS: ServerLimits = { maxBodyBytes: 50 * 1024 * 1024, maxSocketsPerSandbox: 16 };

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
/** The app could not be asked: retryable, unlike a denial. */
function assertAnswered(grant: Grant) {
  if (grant.unavailable) {
    throw new HttpError(503, 'Access could not be checked right now; try again shortly');
  }
}

/**
 * Re-asks on an interval for an open socket. A denial closes it at once; an unanswered ask (app restarting) keeps it
 * open until MAX_RECHECK_FAILURES of them in a row.
 */
function recheckEvery(ms: number, ask: () => Promise<Grant>, need: 'read' | 'write', close: (denied: boolean) => void) {
  let failures = 0;

  return setInterval(() => {
    ask()
      .then((grant) => {
        if (grant.unavailable) {
          failures += 1;

          if (failures >= MAX_RECHECK_FAILURES) {
            close(false);
          }

          return;
        }

        failures = 0;

        if (!allows(grant.access, need)) {
          close(true);
        }
      })
      .catch(() => close(true));
  }, ms);
}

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
  provider: Pick<SandboxProvider, 'exec' | 'connect' | 'helper'>,
  limits: ServerLimits = DEFAULT_LIMITS,
  options: ServerOptions,
) {
  const now = options.now ?? Date.now;

  // Everything except health (and the TLS hook from Caddy's network) must come through Caddy, which adds the secret.
  const assertProxied = (req: http.IncomingMessage, url: URL) => {
    const internalAsk = url.pathname === '/runtime/tls-ask' && isDockerNetwork(req.socket.remoteAddress);

    if (
      url.pathname !== '/runtime/health' &&
      !internalAsk &&
      !sameSecret(req.headers['x-runtime-proxy-secret'], options.proxySecret)
    ) {
      throw new HttpError(403, 'Forbidden');
    }
  };

  // Basic auth credentials ride along on cross-site requests too; only bolt's own pages may write or open sockets.
  const assertSameOrigin = (req: http.IncomingMessage, { upgrade = false } = {}) => {
    const origin = req.headers.origin;
    const write = upgrade || !['GET', 'HEAD'].includes(req.method ?? 'GET');

    if ((origin !== undefined || write) && !options.allowedOrigins.includes(origin ?? '')) {
      throw new HttpError(403, 'Cross-site request refused');
    }
  };

  // Certificates are only issued for previews somebody opened (Let's Encrypt limits are per registered domain).
  const mintedPreviews = new Set<string>();
  const agents = new Map<string, http.Agent>();

  const pooledAgent = (key: string, connect: () => Promise<Duplex>) => {
    let agent = agents.get(key);

    if (!agent) {
      agent = new http.Agent({ keepAlive: true, maxSockets: UPSTREAM_SOCKETS_PER_PREVIEW });
      (agent as unknown as { createConnection: unknown }).createConnection = (
        _options: unknown,
        done: (error: Error | null, socket?: import('node:net').Socket) => void,
      ) => {
        connect().then(
          (stream) => done(null, asSocket(stream)),
          (error) => done(error),
        );
      };
      agents.set(key, agent);
    }

    return agent;
  };
  const agentFor = (target: { id: string; port: number }) =>
    pooledAgent(`${target.id}:${target.port}`, () => provider.connect(target.id, target.port));

  const deployOf = () => {
    if (!options.deploy || !options.appsDomain) {
      throw new HttpError(503, 'Deploying is not configured');
    }

    return options.deploy;
  };

  /** The app name for `<name>.<appsDomain>`, if deploying is on. */
  const appHost = (host: string | undefined) => {
    const match = /^([a-z0-9-]+)\.(.+?)(?::\d+)?$/.exec(host?.toLowerCase() ?? '');

    return options.deploy && match && match[2] === options.appsDomain ? match[1] : undefined;
  };

  // Pooled tunnels point at one container; a new version (or removal) must not reuse them.
  const dropApp = (name: string) => {
    agents.get(`app:${name}`)?.destroy();
    agents.delete(`app:${name}`);
    owners.delete(name);
  };

  // Asked on every request, and each answer lists the containers.
  const owners = new Map<string, { at: number; owner: Promise<string | undefined> }>();

  /** The user who deployed the app; undefined when there is no such app. */
  const ownerOf = (name: string) => {
    const known = owners.get(name);

    if (known && now() - known.at < OWNER_TTL_MS) {
      return known.owner;
    }

    if (owners.size >= MAX_OWNERS) {
      owners.clear();
    }

    const owner = deployOf().ownerOf(name);
    owners.set(name, { at: now(), owner });
    owner.catch(() => owners.delete(name));

    return owner;
  };

  /** Who the user is, once the app has said that they may open this deployed app. */
  const appProfile = async (subject: string, name: string, call?: { fresh: boolean }) => {
    const query = { subject, app: name };
    const grant = await (call ? options.authorize(query, 'read', call) : options.authorize(query, 'read'));
    assertAnswered(grant);

    if (!allows(grant.access, 'read')) {
      throw new HttpError(403, 'You do not have access to this app');
    }

    // An older RakIT answers without one; the app always gets an identity.
    if (!grant.profile) {
      throw new HttpError(503, 'Access could not be checked right now; try again shortly');
    }

    return grant.profile;
  };

  const appSession = (req: http.IncomingMessage, name: string) =>
    verifyApp(options.internalSecret, cookieValue(req.headers.cookie, APP_COOKIE), 'session', name, now());

  /** Lets a signed-in user through to the app: returns the headers the app gets, with the user's identity. */
  const admitToApp = async (
    req: http.IncomingMessage,
    name: string,
    owner: string,
    subject: string,
    { upgrade = false } = {},
  ) => {
    const origin = req.headers.origin;
    const write = upgrade || !['GET', 'HEAD'].includes(req.method ?? 'GET');

    // A page with `Referrer-Policy: no-referrer` posts its own forms with a null origin.
    const ownForm = !upgrade && origin === 'null' && req.headers['sec-fetch-site'] === 'same-origin';

    // Only the app's own pages may write or open sockets.
    if (write && origin !== undefined && !ownForm && origin !== `https://${name}.${options.appsDomain}`) {
      throw new HttpError(403, 'Cross-site request refused');
    }

    const profile = await appProfile(subject, name);

    return { ...appHeaders(req), ...identityHeaders(subject, profile, owner === subject) };
  };

  /** Apps see their real Host; the service's own headers and cookies, and any claimed identity, are removed. */
  const appHeaders = (req: http.IncomingMessage) => {
    const headers: http.OutgoingHttpHeaders = Object.fromEntries(
      Object.entries(req.headers).filter(([name]) => !IDENTITY_HEADER.test(name)),
    );

    const cookies = cookiesWithout(req.headers.cookie, [APP_COOKIE, APP_STATE_COOKIE]);
    headers['x-forwarded-host'] = req.headers.host;
    headers['x-forwarded-proto'] = 'https';

    if (cookies) {
      headers.cookie = cookies;
    } else {
      delete headers.cookie;
    }

    return headers;
  };

  /** Claims from a link token or the cookie, valid for this host. */
  const verifyClaims = (raw: string | undefined, target: { id: string; port: number }) => {
    const claims = raw ? verifyToken(options.proxySecret, raw, now()) : undefined;

    if (!claims || claims.id !== target.id || claims.port !== target.port) {
      throw new HttpError(401, 'Preview access denied');
    }

    return claims;
  };

  /** Valid claims are not enough: the owner must still be allowed to read this host. */
  const admit = async (claims: PreviewClaims, host: string | undefined) => {
    const grant = await options.authorize({ subject: claims.owner, host }, 'read');
    assertAnswered(grant);

    if (!allows(grant.access, 'read')) {
      throw new HttpError(404, 'Not found');
    }

    manager.touch(claims.id);

    return claims;
  };

  /** What the sandboxed app sees: a local Host (dev servers reject unknown ones), no proxy secrets, no bolt cookie. */
  const forwardedHeaders = (req: http.IncomingMessage, target: { port: number }) => {
    const headers: http.OutgoingHttpHeaders = Object.fromEntries(
      Object.entries(req.headers).filter(([name]) => !HOP_HEADERS.has(name)),
    );

    const cookies = cookiesWithout(req.headers.cookie, [COOKIE]);

    headers.host = `localhost:${target.port}`;
    headers['x-forwarded-host'] = req.headers.host;
    headers['x-forwarded-proto'] = 'https';

    if (cookies) {
      headers.cookie = cookies;
    } else {
      delete headers.cookie;
    }

    return headers;
  };

  // Previews share the site with the app host; an app must not plant cookies on it, nor set the ones of this service.
  const upstreamCookies = (setCookie: string[] | undefined) =>
    setCookie
      ?.filter((cookie) => !/^\s*__Host-rakit_app(_state)?\s*=/i.test(cookie))
      .map((cookie) => cookie.replace(/;\s*domain\s*=[^;]*/gi, ''));

  // Frameworks forbid framing by default, but the preview is a frame in the RakIT page. An app that restricts framing
  // stays restricted: to itself and that page, since other previews and deployed apps are same-site and get the cookie.
  const allowFraming = (headers: http.IncomingHttpHeaders) => {
    const policy = `frame-ancestors 'self' ${options.allowedOrigins.join(' ')}`;
    const csp = String(headers['content-security-policy'] ?? '');
    const rewritten = csp.replace(/frame-ancestors[^;,]*/gi, policy);

    if (rewritten !== csp) {
      headers['content-security-policy'] = rewritten;
    } else if (headers['x-frame-options'] !== undefined) {
      headers['content-security-policy'] = csp ? `${csp}, ${policy}` : policy;
    }

    delete headers['x-frame-options'];
  };

  /**
   * Sends the request on. An upstream connection is freed when the exchange ends, complete or not: a complete answer
   * that comes early cuts the rest of the upload.
   */
  const forward = (req: http.IncomingMessage, res: http.ServerResponse, proxied: http.ClientRequest) => {
    res.on('close', () => {
      if (!res.writableFinished || !proxied.writableFinished) {
        req.unpipe(proxied);
        req.resume();
        proxied.destroy();
      }
    });
    proxied.on('response', (response) => response.on('error', () => res.destroy()));
    req.pipe(proxied);
  };

  async function handlePreview(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    target: { id: string; port: number },
  ) {
    // The bolt page is cross-origin isolated (COEP); the framed preview, errors included, must opt in too.
    for (const [name, value] of Object.entries(PREVIEW_HEADERS)) {
      res.setHeader(name, value);
    }

    const cookie = cookieValue(req.headers.cookie, COOKIE);

    if (url.pathname.startsWith(AUTH_PREFIX)) {
      const rest = url.pathname.slice(AUTH_PREFIX.length);
      const slash = rest.indexOf('/');
      const token = slash === -1 ? rest : rest.slice(0, slash);
      let claims: PreviewClaims;

      try {
        claims = verifyClaims(token, target);
      } catch {
        // An old link (e.g. an iframe reload after the token expired) is fine if the cookie still is.
        claims = verifyClaims(cookie, target);
      }

      await admit(claims, req.headers.host);

      const session: PreviewClaims = { ...claims, exp: now() + COOKIE_TTL_MS };

      return res
        .writeHead(302, {
          // One leading slash only: `//evil.com` would leave the preview host.
          location: `/${slash === -1 ? '' : rest.slice(slash).replace(/^[\\/]+/, '')}${url.search}`,
          'set-cookie': `${COOKIE}=${signToken(options.proxySecret, session)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${COOKIE_TTL_MS / 1000}`,
        })
        .end();
    }

    await admit(verifyClaims(cookie, target), req.headers.host);

    if (url.pathname === ERROR_REPORTER_PATH) {
      return res
        .writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
        .end(errorReporter(options.allowedOrigins));
    }

    // Pages are fetched uncompressed so the error reporter can be added to them.
    const page = req.method === 'GET' && ['document', 'iframe'].includes(String(req.headers['sec-fetch-dest']));
    const upstreamHeaders = forwardedHeaders(req, target);

    if (page) {
      upstreamHeaders['accept-encoding'] = 'identity';
    }

    // The client left while access was checked.
    if (res.destroyed) {
      return;
    }

    const proxied = http.request({
      method: req.method,
      path: req.url,
      headers: upstreamHeaders,
      agent: agentFor(target),
    });
    proxied.on('response', (response) => {
      const headers: http.IncomingHttpHeaders = { ...response.headers, ...PREVIEW_HEADERS };
      allowFraming(headers);

      const setCookie = upstreamCookies(response.headers['set-cookie']);

      if (setCookie) {
        headers['set-cookie'] = setCookie;
      }

      const encoding = response.headers['content-encoding'];
      const html = /^text\/html/i.test(response.headers['content-type'] ?? '');

      if (!page || !html || (encoding && encoding !== 'identity')) {
        res.writeHead(response.statusCode ?? 502, headers);
        response.pipe(res);

        return;
      }

      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        size += chunk.length;
      });
      response.on('end', () => {
        const raw = Buffer.concat(chunks);

        // shortcut: huge pages go out unreported rather than held in memory; stream-inject if that ever matters.
        const body = size > MAX_INJECT_BYTES ? raw : Buffer.from(injectErrorReporter(raw.toString('utf8')));
        delete headers['transfer-encoding'];
        headers['content-length'] = String(body.length);
        res.writeHead(response.statusCode ?? 502, headers);
        res.end(body);
      });
    });
    proxied.on('error', (error) => {
      if (res.destroyed) {
        return;
      }

      console.error('[runtime] preview', `${target.id}:${target.port}`, error.message);

      if (!res.headersSent) {
        send(res, 502, { error: `Nothing is answering on port ${target.port} yet` });
      } else {
        res.destroy();
      }
    });
    forward(req, res, proxied);
  }

  async function handleApp(req: http.IncomingMessage, res: http.ServerResponse, url: URL, name: string) {
    // For what this service answers itself; the app decides about its own responses.
    res.setHeader('cache-control', 'no-store');

    const owner = await ownerOf(name);

    if (owner === undefined) {
      return res.writeHead(404, { 'content-type': 'text/plain' }).end(`No app named ${name}`);
    }

    const givenState = cookieValue(req.headers.cookie, APP_STATE_COOKIE);
    const cookieState = givenState && APP_STATE.test(givenState) ? givenState : undefined;
    const session = appSession(req, name);

    if (isAppAuth(req, url)) {
      const [token, path = ''] = url.pathname.slice(APP_AUTH_PREFIX.length).split('/');
      const grant = verifyApp(options.internalSecret, token, 'grant', name, now());

      // The state ties the link to the browser that asked for it.
      if (grant && cookieState && grant.state === hashState(cookieState)) {
        const claims = { use: 'session' as const, app: name, subject: grant.subject, exp: now() + COOKIE_TTL_MS };
        res.setHeader('set-cookie', appCookie(APP_COOKIE, signApp(options.internalSecret, claims), COOKIE_TTL_MS));
      } else if (!session && !(grant && cookieState)) {
        return res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' }).end(SIGN_IN_FAILED);
      }

      // Another tab may have replaced the state meanwhile: without a session the page signs in again with that one.
      return res.writeHead(302, { location: decodeReturn(path) }).end();
    }

    if (!session) {
      if (!isNavigation(req)) {
        throw new HttpError(401, 'Not authenticated');
      }

      // Kept when there is one: a second tab must not invalidate the sign-in under way in the first.
      const state = cookieState ?? randomBytes(16).toString('hex');

      return res
        .writeHead(302, {
          location: `${options.allowedOrigins[0]}/access/app/${name}/${state}/${encodeReturn(url.pathname + url.search)}`,
          'set-cookie': appCookie(APP_STATE_COOKIE, state, APP_STATE_TTL_MS),
        })
        .end();
    }

    const forwarded = await admitToApp(req, name, owner, session.subject);

    // The client left while access was checked.
    if (res.destroyed) {
      return;
    }

    const proxied = http.request({
      method: req.method,
      path: req.url,
      headers: forwarded,
      agent: pooledAgent(`app:${name}`, () => deployOf().connect(name)),
    });
    proxied.on('response', (response) => {
      const headers: Record<string, string | string[] | undefined> = { ...response.headers };
      const csp = response.headers['content-security-policy'];
      res.removeHeader('cache-control');

      // Other apps may not frame this one unless it says so itself. A 304 leaves the headers of the stored page alone.
      if (
        response.statusCode !== 304 &&
        response.headers['x-frame-options'] === undefined &&
        !/(^|[;,])\s*frame-ancestors(?![\w-])/i.test(String(csp ?? ''))
      ) {
        headers['content-security-policy'] = [...(csp ? [String(csp)] : []), "frame-ancestors 'self'"];
      }

      // Apps share the apps domain's parent with bolt; they must not set cookies for the parent domain.
      const setCookie = upstreamCookies(response.headers['set-cookie']);

      if (setCookie) {
        headers['set-cookie'] = setCookie;
      }

      res.writeHead(response.statusCode ?? 502, headers);
      response.pipe(res);
    });
    proxied.on('error', (error) => {
      if (res.destroyed) {
        return;
      }

      if (res.headersSent) {
        return res.destroy();
      }

      if (error.message.startsWith('no app')) {
        return res.writeHead(404, { 'content-type': 'text/plain' }).end(`No app named ${name}`);
      }

      console.error('[runtime] app', name, error.message);
      res.writeHead(502, { 'content-type': 'text/plain' }).end(`${name} is not answering`);
    });
    forward(req, res, proxied);
  }

  /** The sign-in path belongs to this service, before and after URL normalization. */
  const isAppAuth = (req: http.IncomingMessage, url: URL) =>
    [req.url ?? '', url.pathname].some((path) => path.startsWith(APP_AUTH_PREFIX));

  async function upgradeApp(req: http.IncomingMessage, socket: Duplex, head: Buffer, url: URL, name: string) {
    const owner = await ownerOf(name);

    if (owner === undefined || isAppAuth(req, url)) {
      throw new HttpError(404, 'Not found');
    }

    const session = appSession(req, name);

    if (!session) {
      throw new HttpError(401, 'Not authenticated');
    }

    const { subject } = session;
    const forwarded = await admitToApp(req, name, owner, subject, { upgrade: true });

    await tunnelSocket(
      req,
      socket,
      head,
      forwarded,
      () => deployOf().connect(name),
      () => options.authorize({ subject, app: name }, 'read', { fresh: true }),
    );
  }

  /** Connects a client's WebSocket to an upstream server and re-asks `authorize` while it is open. */
  async function tunnelSocket(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    forwarded: http.OutgoingHttpHeaders,
    connect: () => Promise<Duplex>,
    ask: () => Promise<Grant>,
  ) {
    if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      throw new HttpError(400, 'Only WebSocket upgrades are supported');
    }

    const upstream = await connect();

    if (socket.destroyed) {
      upstream.destroy();
      return;
    }

    socket.on('close', () => upstream.destroy());

    // Tunnel only after a 101: any other answer ends the connection.
    let deadline: NodeJS.Timeout | undefined;
    const accepted = await new Promise<{ headers: http.IncomingHttpHeaders; rest: Buffer }>((resolve, reject) => {
      deadline = setTimeout(() => reject(new HttpError(504, 'The socket was not answered')), HANDSHAKE_MS);
      http
        .request({ method: 'GET', path: req.url, headers: forwarded, createConnection: () => asSocket(upstream) })
        .on('upgrade', (response, _stream, rest) => {
          upstream.on('close', () => socket.end());
          resolve({ headers: response.headers, rest });
        })
        .on('response', (response) => reject(new HttpError(response.statusCode ?? 502, 'The socket was refused')))
        .on('error', reject)
        .end();
    })
      .catch((error) => {
        refuseUpgrade(socket, error);
        upstream.destroy();
      })
      .finally(() => clearTimeout(deadline));

    if (!accepted || socket.destroyed) {
      return;
    }

    const setCookie = upstreamCookies(accepted.headers['set-cookie']);

    const headers = Object.entries({ ...accepted.headers, ...(setCookie ? { 'set-cookie': setCookie } : {}) }).flatMap(
      ([name, value]) => (Array.isArray(value) ? value : [value]).map((v) => `${name}: ${v}`),
    );
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headers.join('\r\n')}\r\n\r\n`, 'latin1');
    socket.write(accepted.rest);
    upstream.write(head);
    upstream.on('error', () => socket.destroy());
    socket.pipe(upstream).pipe(socket);

    // Someone who lost access must not keep an open socket.
    const recheck = recheckEvery(options.recheckMs ?? 60_000, ask, 'read', () => socket.destroy());
    socket.on('close', () => clearInterval(recheck));
  }

  async function upgradePreview(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    url: URL,
    target: { id: string; port: number },
  ) {
    const claims = verifyClaims(cookieValue(req.headers.cookie, COOKIE), target);
    await admit(claims, req.headers.host);

    await tunnelSocket(
      req,
      socket,
      head,
      forwardedHeaders(req, target),
      () => provider.connect(target.id, target.port),
      () => options.authorize({ subject: claims.owner, host: req.headers.host }, 'read', { fresh: true }),
    );
  }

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
  type Watcher = { subscribers: Set<WebSocket>; stop: () => void; lastRun?: unknown };
  const watchers = new Map<string, Watcher>();

  // Identity comes only from Caddy's X-Auth-User; the service must never be reachable without Caddy in front.
  const userOf = (req: http.IncomingMessage) => {
    // Node gives one character per byte; RakIT knows its users by the UTF-8 text.
    const user = Buffer.from(String(req.headers['x-auth-user'] ?? ''), 'latin1').toString('utf8');

    if (!user || user.includes('\ufffd')) {
      throw new HttpError(401, 'Not authenticated');
    }

    return user;
  };

  /** Asks the app; the quota follows the lease holder, and the sandbox counts as used. */
  const grantFor = async (user: string, id: string, need: 'read' | 'write', call?: { fresh: boolean }) => {
    const query = { subject: user, sandboxId: id };
    const grant = await (call ? options.authorize(query, need, call) : options.authorize(query, need));
    assertAnswered(grant);

    if (grant.access === 'none') {
      throw new HttpError(404, 'Sandbox not found');
    }

    if (!allows(grant.access, need)) {
      throw new HttpError(403, 'Workspace is read-only');
    }

    manager.assign(id, grant.quotaOwner ?? user);
    manager.touch(id);

    return grant;
  };

  const sandboxOf = async (req: http.IncomingMessage, url: URL, need: (rest: string) => 'read' | 'write') => {
    const user = userOf(req);
    const match = SANDBOX_ROUTE.exec(url.pathname);

    if (!match || !manager.has(match[1])) {
      throw new HttpError(404, 'Sandbox not found');
    }

    const rest = match[2] ?? '';
    const required = need(rest);
    await grantFor(user, match[1], required);

    // Said with a code of its own, after the access check: a page that only saw a failed call would open the sandbox again.
    if (manager.evicted(match[1])) {
      throw new HttpError(409, EVICTED, 'evicted');
    }

    return { user, id: match[1], rest };
  };

  const templateJobs = createTemplateJobs(runTemplateInit, (id) => manager.touch(id));

  async function handleInternal(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (!sameSecret(req.headers['x-rakit-internal'], options.internalSecret)) {
      throw new HttpError(404, 'Not found');
    }

    const match = /^\/runtime\/internal\/sandboxes\/([^/]+)\/(git|template-init|template-status)$/.exec(url.pathname);

    if (!match || req.method !== 'POST' || !SANDBOX_ID.test(match[1])) {
      throw new HttpError(404, 'Not found');
    }

    if (match[2] === 'template-status') {
      return send(res, 200, { job: templateJobs.status(match[1]) });
    }

    // Stopped counts too (idle, or the holder opened another workspace): git in a stopped container is a server error.
    if (!manager.info(match[1])?.running) {
      throw new HttpError(409, 'Sandbox is not running');
    }

    if (match[2] === 'template-init') {
      let init;

      try {
        init = parseTemplateInit(await json(req));
      } catch (error) {
        throw error instanceof GitRequestError ? new HttpError(400, error.message) : error;
      }

      return send(res, 202, { job: templateJobs.start(provider, match[1], init) });
    }

    // The body of clone/fetch/push carries the auth header: it is never logged, and runRemote's errors are scrubbed.
    let request;

    try {
      request = parseGitRequest(await json(req));
    } catch (error) {
      throw error instanceof GitRequestError ? new HttpError(400, error.message) : error;
    }

    manager.touch(match[1]);

    try {
      const summary = request.op === 'changes';
      const run = () =>
        request.op === 'clone' || request.op === 'fetch' || request.op === 'push'
          ? runRemote(provider, match[1], request)
          : runGit(provider, match[1], request, { deadlineMs: summary ? CHANGES_DEADLINE_MS : undefined });
      const readOnly = request.op === 'status' || request.op === 'log' || request.op === 'show';

      return send(res, 200, await (readOnly ? run() : gitLock(match[1], run, summary ? CHANGES_WAIT_MS : undefined)));
    } catch (error) {
      if (error instanceof GitRemoteError || error instanceof GitStateError) {
        // The code only: fixed words, never the request (it carries the auth header).
        console.warn(`[git] ${request.op} refused: ${error.code}`);
      }

      if (error instanceof GitRemoteError) {
        return send(res, 409, { error: error.message, code: error.code, ...(error.findings ? { findings: error.findings } : {}) });
      }

      if (error instanceof GitStateError) {
        throw new HttpError(409, error.message, error.code);
      }

      throw error instanceof GitRequestError ? new HttpError(400, error.message) : error;
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = requestUrl(req);

    // App-to-runtime channel: its own secret instead of Caddy's headers; Caddy answers 404 for it from outside.
    if (url.pathname.startsWith('/runtime/internal/')) {
      return handleInternal(req, res, url);
    }

    assertProxied(req, url);

    const app = appHost(req.headers.host);

    if (app) {
      return handleApp(req, res, url, app);
    }

    const target = parsePreviewHost(req.headers.host, options.previewDomain);

    if (target) {
      return handlePreview(req, res, url, target);
    }

    if (url.pathname === '/runtime/tls-ask') {
      const askedApp = appHost(url.searchParams.get('domain') ?? undefined);

      if (askedApp) {
        return send(res, (await deployOf().exists(askedApp)) ? 200 : 404, {});
      }

      const host = parsePreviewHost(url.searchParams.get('domain') ?? undefined, options.previewDomain);

      return send(res, host && manager.has(host.id) && mintedPreviews.has(`${host.id}:${host.port}`) ? 200 : 404, {});
    }

    if (url.pathname === '/runtime/health') {
      return res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    }

    assertSameOrigin(req);

    if (url.pathname === '/runtime/sandboxes' && req.method === 'POST') {
      const user = userOf(req);
      const { sandboxId } = await json(req);

      if (typeof sandboxId !== 'string' || !SANDBOX_ID.test(sandboxId)) {
        throw new HttpError(400, 'sandboxId is required');
      }

      const grant = await options.authorize({ subject: user, sandboxId }, 'read');
      assertAnswered(grant);

      if (grant.access === 'none') {
        throw new HttpError(404, 'Sandbox not found');
      }

      const opened = await manager.openById(grant.quotaOwner ?? user, sandboxId);
      await installRunner(provider, opened.id).catch((e) =>
        console.error('[runtime] runner install', opened.id, e.message),
      );

      return send(res, 200, { ...opened, previewDomain: options.previewDomain });
    }

    if (url.pathname === '/runtime/deploy-config' && req.method === 'GET') {
      userOf(req);

      if (!options.deploy || !options.appsDomain) {
        throw new HttpError(404, 'Deploying is not configured');
      }

      return send(res, 200, { appsDomain: options.appsDomain });
    }

    const appGrant = APP_GRANT_ROUTE.exec(url.pathname);

    if (appGrant && req.method === 'GET') {
      res.setHeader('cache-control', 'no-store');

      const subject = userOf(req);
      const [, name, state, path] = appGrant;

      if ((await ownerOf(name)) === undefined) {
        throw new HttpError(404, 'App not found');
      }

      await appProfile(subject, name, { fresh: true });

      const claims = { use: 'grant' as const, app: name, subject, state: hashState(state), exp: now() + TOKEN_TTL_MS };
      const token = signApp(options.internalSecret, claims);

      return res
        .writeHead(302, { location: `https://${name}.${options.appsDomain}${APP_AUTH_PREFIX}${token}/${path}` })
        .end();
    }

    if (url.pathname === '/runtime/deployments' && req.method === 'GET') {
      return send(res, 200, await deployOf().list(userOf(req)));
    }

    const deployment = DEPLOYMENT_ROUTE.exec(url.pathname);

    if (deployment && req.method === 'DELETE') {
      await deployOf().remove(userOf(req), deployment[1]);
      dropApp(deployment[1]);

      return send(res, 204);
    }

    const { user, id, rest } = await sandboxOf(req, url, (r) =>
      WRITE_ROUTES.has(`${req.method} ${r}`) ? 'write' : 'read',
    );
    const ops = opsFor(id);
    const route = `${req.method} ${rest}`;

    switch (route) {
      case 'GET /preview-token': {
        const port = Number(url.searchParams.get('port'));

        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new HttpError(400, 'port must be 1-65535');
        }

        const token = signToken(options.proxySecret, { id, owner: user, port, exp: now() + TOKEN_TTL_MS });
        mintedPreviews.add(`${id}:${port}`);

        return send(res, 200, { url: `https://p-${id}-${port}.${options.previewDomain}${AUTH_PREFIX}${token}` });
      }
      case 'POST /deploy': {
        const { name, database } = await json(req);
        const result = await deployOf().deploy(user, id, typeof name === 'string' ? name : '', database ?? undefined);
        dropApp(result.name);

        return send(res, 200, result);
      }
      case 'DELETE ':
        await manager.stopById(id);
        return send(res, 204);
      case 'POST /restored':
        manager.settle(id);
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

      // A call that was under way when its sandbox was stopped for the user's other workspace: not a plain failure, or the page opens it again.
      const failed = SANDBOX_ROUTE.exec(requestUrl(req).pathname)?.[1];

      if (failed && manager.evicted(failed)) {
        return send(res, 409, { error: EVICTED, code: 'evicted' });
      }

      if (error instanceof DeployRequestError) {
        return send(res, error.status, {
          error: error.message,
          ...(error.logs !== undefined ? { logs: error.logs } : {}),
        });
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

      // Sign-in links carry a token.
      const path = req.url?.replace(/\/__(rakit|bolt)_auth\/[^/?]+/, '/__$1_auth/…');
      console.error('[runtime]', req.method, path, error);
      send(res, 500, { error: 'Internal error' });
    });
  });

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

    // Output chunks can end mid-character; the decoder carries the partial bytes into the next chunk.
    const decoder = new StringDecoder('utf8');
    session.onData((chunk) => {
      const text = decoder.write(Buffer.from(chunk));

      if (text && socket.readyState === socket.OPEN) {
        socket.send(text);
      }
    });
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
      const created: Watcher = {
        subscribers,
        stop: () => {
          stopWatch();
          stopPorts();
          stopRun();
        },
      };
      const stopRun = ops.watchRun((status) => {
        created.lastRun = status;
        push({ type: 'run', status });
      });
      watcher = created;
      watchers.set(id, watcher);
    }

    const current = watcher;
    current.subscribers.add(socket);

    if (current.lastRun !== undefined) {
      socket.send(JSON.stringify({ type: 'run', status: current.lastRun }));
    }

    // Heartbeat: keeps an idle but open tab's sandbox from being reaped.
    socket.on('message', (data, isBinary) => {
      try {
        if (!isBinary && JSON.parse(data.toString())?.type === 'ping') {
          manager.touch(id);
        }
      } catch {
        // Not JSON; ignore.
      }
    });
    socket.on('close', () => {
      current.subscribers.delete(socket);

      if (!current.subscribers.size) {
        current.stop();
        watchers.delete(id);
      }
    });
  }

  const refuseUpgrade = (socket: Duplex, error: unknown) => {
    const status = error instanceof HttpError ? error.status : 502;
    socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
    socket.resume(); // Unread input would keep the socket from closing.
  };

  async function upgradeSandbox(req: http.IncomingMessage, socket: Duplex, head: Buffer, url: URL) {
    const subject = userOf(req);
    const match = SANDBOX_ROUTE.exec(url.pathname);

    if (!match || !manager.has(match[1])) {
      throw new HttpError(404, 'Sandbox not found');
    }

    const id = match[1];
    const rest = match[2];

    if (rest !== '/exec' && rest !== '/events') {
      throw new HttpError(404, 'Not found');
    }

    const need = rest === '/exec' ? 'write' : 'read';

    // Fresh for a terminal: it opens right after a take-over, when the cache may still hold the read-only answer.
    await grantFor(subject, id, need, need === 'write' ? { fresh: true } : undefined);

    if ((sockets.get(id) ?? 0) >= limits.maxSocketsPerSandbox) {
      throw new HttpError(429, 'Too many connections to this sandbox');
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.set(id, (sockets.get(id) ?? 0) + 1);

      // Access can be taken away while a socket is open; ask again and hang up when it no longer suffices.
      const recheck = recheckEvery(
        options.recheckMs ?? 60_000,
        () => options.authorize({ subject, sandboxId: id }, need, { fresh: true }),
        need,
        (denied) => (denied ? ws.close(1008, 'access revoked') : ws.close(1013, 'access could not be checked')),
      );
      ws.on('close', () => {
        clearInterval(recheck);
        sockets.set(id, (sockets.get(id) ?? 1) - 1);
      });

      if (rest === '/exec') {
        onExec(ws, id, url).catch((error) => {
          console.error('[runtime] exec', error);
          ws.close(1011, 'exec failed');
        });
      } else {
        onEvents(ws, id);
      }
    });
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', ignore); // `close` follows and ends the rest.

    try {
      const url = requestUrl(req);
      assertProxied(req, url);

      const app = appHost(req.headers.host);

      if (app) {
        upgradeApp(req, socket, head, url, app).catch((error) =>
          refuseUpgrade(socket, error.message?.startsWith('no app') ? new HttpError(404, 'No such app') : error),
        );
        return;
      }

      const target = parsePreviewHost(req.headers.host, options.previewDomain);

      if (target) {
        upgradePreview(req, socket, head, url, target).catch((error) => refuseUpgrade(socket, error));
        return;
      }

      assertSameOrigin(req, { upgrade: true });

      upgradeSandbox(req, socket, head, url).catch((error) => refuseUpgrade(socket, error));
    } catch (error) {
      refuseUpgrade(socket, error);
    }
  });

  return server;
}

const minutes = (name: string, fallback: number) => Number(process.env[name] ?? fallback) * 60_000;

/** Domains come from the environment only; there is no built-in default. */
export function serverConfig(env: NodeJS.ProcessEnv): { previewDomain: string; appsDomain?: string } {
  const previewDomain = env.RUNTIME_PREVIEW_DOMAIN?.trim();

  if (!previewDomain) {
    throw new Error('RUNTIME_PREVIEW_DOMAIN is required');
  }

  if (!env.RUNTIME_DEPLOY_DOCKER_SOCKET) {
    return { previewDomain };
  }

  const appsDomain = env.RUNTIME_APPS_DOMAIN?.trim();

  if (!appsDomain) {
    throw new Error('RUNTIME_APPS_DOMAIN is required');
  }

  return { previewDomain, appsDomain };
}

/** What sandboxes, app containers and app image builds get from the site configuration. */
export function containerEnvs(env: NodeJS.ProcessEnv) {
  const app = { ...proxyEnv(env), ...mirrorEnv(env) };

  return { sandbox: { ...app, ...nugetEnv(env) }, app, buildArgs: feedBuildArgs(env) };
}

export async function main() {
  const socketPath = process.env.RUNTIME_DOCKER_SOCKET;

  if (!socketPath) {
    throw new Error('RUNTIME_DOCKER_SOCKET is required');
  }

  const ociRuntime = process.env.RUNTIME_OCI_RUNTIME || undefined;
  const envs = containerEnvs(process.env);
  const provider = new DockerProvider(socketPath, { ociRuntime, dns: sandboxDns(process.env), env: envs.sandbox });
  console.log(`[runtime] sandboxes run on ${ociRuntime ?? 'the daemon default runtime (runc)'}`);
  const internalSecret = process.env.RAKIT_INTERNAL_SECRET;

  if (!internalSecret || internalSecret.length < 32) {
    throw new Error('RAKIT_INTERNAL_SECRET (at least 32 characters) is required');
  }

  const appUrl = process.env.RAKIT_APP_URL ?? 'http://app-prod:5173';
  const authorize = createAuthorize({ url: `${appUrl}/api/internal/authorize`, secret: internalSecret });
  const manager = new SandboxManager(
    provider,
    {
      image: process.env.RUNTIME_IMAGE ?? 'bolt-sandbox:latest',
      cpus: Number(process.env.RUNTIME_CPUS ?? 1),
      memoryMb: Number(process.env.RUNTIME_MEMORY_MB ?? 1536),
      pids: Number(process.env.RUNTIME_PIDS ?? 512),
      maxPerUser: Number(process.env.RUNTIME_MAX_PER_USER ?? 1),
      maxGlobal: Number(process.env.RUNTIME_MAX_GLOBAL ?? 3),
      idleStopMs: minutes('RUNTIME_IDLE_STOP_MIN', 30),
      preemptIdleMs: minutes('RUNTIME_PREEMPT_IDLE_MIN', 10),
      volumeTtlMs: minutes('RUNTIME_VOLUME_TTL_DAYS', 30) * 24 * 60,
    },
    Date.now,
    async (id) => (await authorize({ sandboxId: id })).retain,
  );
  // Last line of defence: one bad request must never take down every user's terminals.
  process.on('unhandledRejection', (error) => console.error('[runtime] unhandled rejection', error));
  process.on('uncaughtException', (error) => console.error('[runtime] uncaught exception', error));
  await manager.init();
  setInterval(() => manager.sweep().catch((error) => console.error('[runtime] sweep', error)), 60_000);

  const port = Number(process.env.PORT ?? 7070);
  const proxySecret = process.env.RUNTIME_PROXY_SECRET;

  if (!proxySecret || proxySecret.length < 32) {
    throw new Error('RUNTIME_PROXY_SECRET (at least 32 characters) is required');
  }

  const { previewDomain, appsDomain } = serverConfig(process.env);
  // Previews live under the app host (p-….<preview domain>), so the app origin follows from the preview domain.
  // Comma-separated; defaults to the bolt host that the preview domain hangs off.
  const allowedOrigins = (process.env.RUNTIME_ALLOWED_ORIGIN ?? `https://${previewDomain}`)
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  const deploySocket = process.env.RUNTIME_DEPLOY_DOCKER_SOCKET;
  let deploy: DeployService | undefined;

  if (deploySocket) {
    const target = new DeployTarget(new Docker({ socketPath: deploySocket }), {
      env: envs.app,
      buildArgs: envs.buildArgs,
    });
    target.ensureEdge().catch((error) => console.error('[runtime] deploy edge', error));
    deploy = createDeployService(
      target,
      { exec: (id, argv, opts) => provider.exec(id, argv, opts), ops: (id) => createSandboxOps(provider, id) },
      { appsDomain: appsDomain! },
    );
  }

  createServer(manager, (id) => createSandboxOps(provider, id), provider, DEFAULT_LIMITS, {
    proxySecret,
    internalSecret,
    previewDomain,
    allowedOrigins,
    authorize,
    appsDomain: deploy ? appsDomain : undefined,
    deploy,
  }).listen(port, () => console.log(`[runtime] listening on :${port}`));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
