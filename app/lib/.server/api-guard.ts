import { isServerMode, requireUser } from '~/lib/.server/org/auth';
import { getAuthHeaderName, getRequestUser, isAdmin, type UsageContext } from '~/lib/.server/usage/identity';
import { isAllowedOrigin } from '~/lib/security';

export const ADMIN_ONLY_PATHS = ['/api/mcp-update-config', '/api/system', '/api/git-info', '/api/update', '/api/admin'];

/*
 * Mirrors react-router's getNormalizedPath (case-sensitive `/_.data` then `.data` suffix), so the guard
 * and the router agree on the route a single-fetch URL reaches. Returns null on malformed percent-encoding.
 */
export function normalizeApiPath(pathname: string): string | null {
  try {
    const decoded = decodeURIComponent(pathname);
    const stripped = decoded.endsWith('/_.data') ? decoded.replace(/_\.data$/, '') : decoded.replace(/\.data$/, '');

    return stripped.toLowerCase().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/** Runtime-service callers carry a shared secret (>= 32 chars) in X-Rakit-Internal; compared in constant time. */
export function internalSecretOk(request: Request, env: Record<string, unknown>): boolean {
  const secret = env.RAKIT_INTERNAL_SECRET;
  const given = request.headers.get('X-Rakit-Internal') ?? '';

  if (typeof secret !== 'string' || secret.length < 32 || given.length !== secret.length) {
    return false;
  }

  let diff = 0;

  for (let i = 0; i < secret.length; i++) {
    diff |= secret.charCodeAt(i) ^ given.charCodeAt(i);
  }

  return diff === 0;
}

/*
 * Central gate for /api/* in server mode (AUTH_USER_HEADER set): requires the proxy identity,
 * rejects cross-origin writes and limits admin-only paths. Returns null to let the request through.
 */
export function guardApiRequest(request: Request, env: Record<string, unknown>): Response | null {
  const context: UsageContext = { cloudflare: { env: env as Partial<Env> } };

  if (!getAuthHeaderName(context)) {
    return null;
  }

  const path = normalizeApiPath(new URL(request.url).pathname);

  if (path === null) {
    return Response.json({ error: 'Bad request' }, { status: 400 });
  }

  if (!(path === '/api' || path.startsWith('/api/')) || path === '/api/health') {
    return null;
  }

  // Service-to-service: the secret replaces identity and Origin checks (and is the only way in).
  if (path.startsWith('/api/internal/')) {
    return internalSecretOk(request, env) ? null : Response.json({ error: 'Not found' }, { status: 404 });
  }

  const user = getRequestUser(request, context);

  if (!user) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }

  const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(request.method);

  if (isWrite && request.headers.has('origin') && !isAllowedOrigin(request)) {
    return Response.json({ error: 'Origin not allowed' }, { status: 403 });
  }

  // With D1/R2 present, guardApiUser decides admin-only paths by role (group-mapped admins included).
  if (!isServerMode(context) && isAdminOnly(path) && !isAdmin(user, context)) {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }

  return null;
}

const isAdminOnly = (path: string) => ADMIN_ONLY_PATHS.some((p) => path === p || path.startsWith(`${p}/`));

/*
 * Second stage (server mode only): disabled accounts are refused on every /api/* route, and admin-only paths
 * follow the `admin` role. Skips /api/health and /api/internal/* without touching the database.
 */
export async function guardApiUser(request: Request, context: UsageContext): Promise<Response | null> {
  if (!isServerMode(context)) {
    return null;
  }

  const path = normalizeApiPath(new URL(request.url).pathname);

  if (path === null) {
    return Response.json({ error: 'Bad request' }, { status: 400 });
  }

  if (!(path === '/api' || path.startsWith('/api/')) || path === '/api/health' || path.startsWith('/api/internal/')) {
    return null;
  }

  const env = await requireUser(request, context);

  if (env instanceof Response) {
    return env;
  }

  return isAdminOnly(path) && env.user.role !== 'admin' ? Response.json({ error: 'Forbidden' }, { status: 403 }) : null;
}

/** The one entry point workers/app.ts uses: stage one, then (only if it passes) stage two. */
export async function guardApi(
  request: Request,
  env: Record<string, unknown>,
  context: UsageContext,
): Promise<Response | null> {
  return guardApiRequest(request, env) ?? (await guardApiUser(request, context));
}
