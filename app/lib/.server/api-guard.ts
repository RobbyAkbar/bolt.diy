import { getAuthHeaderName, getRequestUser, isAdmin } from '~/lib/.server/usage/identity';
import { isAllowedOrigin } from '~/lib/security';

export const ADMIN_ONLY_PATHS = ['/api/mcp-update-config', '/api/system', '/api/git-info', '/api/update'];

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

/*
 * Central gate for /api/* in server mode (AUTH_USER_HEADER set): requires the proxy identity,
 * rejects cross-origin writes and limits admin-only paths. Returns null to let the request through.
 */
export function guardApiRequest(request: Request, env: Record<string, unknown>): Response | null {
  const context = { cloudflare: { env: env as Partial<Env> } };

  if (!getAuthHeaderName(context)) {
    return null;
  }

  const path = normalizeApiPath(new URL(request.url).pathname);

  if (path === null) {
    return Response.json({ error: 'Bad request' }, { status: 400 });
  }

  if (!(path === '/api' || path.startsWith('/api/')) || path === '/api/health' || request.method === 'OPTIONS') {
    return null;
  }

  const user = getRequestUser(request, context);

  if (!user) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }

  const isWrite = request.method !== 'GET' && request.method !== 'HEAD';

  if (isWrite && request.headers.has('origin') && !isAllowedOrigin(request)) {
    return Response.json({ error: 'Origin not allowed' }, { status: 403 });
  }

  if (ADMIN_ONLY_PATHS.some((p) => path === p || path.startsWith(`${p}/`)) && !isAdmin(user, context)) {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }

  return null;
}
