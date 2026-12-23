import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { hasGitHost } from '~/lib/.server/git/store';
import { isServerMode } from '~/lib/.server/org/auth';
import { readEnv, type UsageContext } from '~/lib/.server/usage/identity';

export const DEFAULT_GIT_HOSTS = 'github.com,gitlab.com';

const MAX_REDIRECTS = 3;

// Exact match on a bare hostname: no port, userinfo, IP literals or subdomain tricks.
export function isAllowedGitHost(host: string, allowed: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');

  return /^[a-z0-9.-]+$/.test(h) && allowed.includes(h);
}

// Allowed headers to forward to the target server
const ALLOW_HEADERS = [
  'accept-encoding',
  'accept-language',
  'accept',
  'access-control-allow-origin',
  'authorization',
  'cache-control',
  'connection',
  'content-length',
  'content-type',
  'dnt',
  'pragma',
  'range',
  'referer',
  'user-agent',
  'x-authorization',
  'x-http-method-override',
  'x-requested-with',
];

// Headers to expose from the target server's response
const EXPOSE_HEADERS = [
  'accept-ranges',
  'age',
  'cache-control',
  'content-length',
  'content-language',
  'content-type',
  'date',
  'etag',
  'expires',
  'last-modified',
  'pragma',
  'server',
  'transfer-encoding',
  'vary',
  'x-github-request-id',
  'x-redirected-url',
];

// Handle all HTTP methods
export async function action({ request, params, context }: ActionFunctionArgs) {
  return handleProxyRequest(request, params['*'], context);
}

export async function loader({ request, params, context }: LoaderFunctionArgs) {
  return handleProxyRequest(request, params['*'], context);
}

async function handleProxyRequest(request: Request, path: string | undefined, context: unknown) {
  try {
    if (!path) {
      return Response.json({ error: 'Invalid proxy URL format' }, { status: 400 });
    }

    // This route has no session: server mode + a configured company host is all it can see, and it is enough.
    const ctx = context as UsageContext;

    if (isServerMode(ctx) && (await hasGitHost(ctx.cloudflare!.env!.USAGE_DB!))) {
      return Response.json({ error: 'Not found' }, { status: 404 });
    }

    // Handle CORS preflight request
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 200,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
          'Access-Control-Allow-Headers': ALLOW_HEADERS.join(', '),
          'Access-Control-Expose-Headers': EXPOSE_HEADERS.join(', '),
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    // Extract domain and remaining path
    const parts = path.match(/([^\/]+)\/?(.*)/);

    if (!parts) {
      return Response.json({ error: 'Invalid path format' }, { status: 400 });
    }

    const domain = parts[1];
    const remainingPath = parts[2] || '';

    // Reconstruct the target URL with query parameters
    const url = new URL(request.url);
    const targetURL = `https://${domain}/${remainingPath}${url.search}`;

    // Unset, empty or blank (e.g. empty compose interpolation) means the default list.
    const configured = readEnv(context as Parameters<typeof readEnv>[0], 'GIT_PROXY_ALLOWED_HOSTS')?.trim();

    const allowed = (configured || DEFAULT_GIT_HOSTS)
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);

    if (!isAllowedGitHost(domain, allowed)) {
      return Response.json({ error: 'Host not allowed' }, { status: 403 });
    }

    // Filter and prepare headers
    const headers = new Headers();

    // Only forward allowed headers
    for (const header of ALLOW_HEADERS) {
      if (request.headers.has(header)) {
        headers.set(header, request.headers.get(header)!);
      }
    }

    // Set the host header
    headers.set('Host', domain);

    // Set Git user agent if not already present
    if (!headers.has('user-agent') || !headers.get('user-agent')?.startsWith('git/')) {
      headers.set('User-Agent', 'git/@isomorphic-git/cors-proxy');
    }

    /*
     * `duplex` is required by undici/Node when streaming a request body, but it is
     * absent from the Cloudflare `RequestInit` type, so widen it locally.
     */
    const fetchOptions: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      headers,
      redirect: 'manual',
    };

    // Add body for non-GET/HEAD requests
    if (!['GET', 'HEAD'].includes(request.method)) {
      fetchOptions.body = request.body;
      fetchOptions.duplex = 'half';
    }

    // Forward the request to the target URL
    let response = await fetch(targetURL, fetchOptions);
    let finalUrl = targetURL;
    let hops = 0;

    const canFollow = ['GET', 'HEAD'].includes(request.method);

    while ([301, 302, 303, 307, 308].includes(response.status)) {
      let next: URL | null = null;

      try {
        const location = response.headers.get('location');

        next = location ? new URL(location, finalUrl) : null;
      } catch {
        // invalid Location: treated as disallowed below
      }

      if (
        !canFollow ||
        hops >= MAX_REDIRECTS ||
        !next ||
        next.protocol !== 'https:' ||
        !isAllowedGitHost(next.hostname, allowed) ||
        next.port
      ) {
        return Response.json({ error: 'Redirect to a host that is not allowed' }, { status: 502 });
      }

      hops++;

      // the old `redirect: 'follow'` dropped credentials on cross-host redirects
      if (next.hostname !== new URL(finalUrl).hostname) {
        headers.delete('authorization');
      }

      finalUrl = next.href;
      headers.set('Host', next.hostname);
      response = await fetch(finalUrl, fetchOptions);
    }

    // Create response headers
    const responseHeaders = new Headers();

    // Add CORS headers
    responseHeaders.set('Access-Control-Allow-Origin', '*');
    responseHeaders.set('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
    responseHeaders.set('Access-Control-Allow-Headers', ALLOW_HEADERS.join(', '));
    responseHeaders.set('Access-Control-Expose-Headers', EXPOSE_HEADERS.join(', '));

    // Copy exposed headers from the target response
    for (const header of EXPOSE_HEADERS) {
      // Skip content-length as we'll use the original response's content-length
      if (header === 'content-length') {
        continue;
      }

      if (response.headers.has(header)) {
        responseHeaders.set(header, response.headers.get(header)!);
      }
    }

    // If the response was redirected, add the x-redirected-url header
    if (hops > 0) {
      responseHeaders.set('x-redirected-url', finalUrl);
    }

    // Return the response with the target's body stream piped directly
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders,
    });
  } catch (error) {
    console.error('Proxy error:', error);
    return Response.json(
      {
        error: 'Proxy error',
        message: error instanceof Error ? error.message : 'Unknown error',
        url: path ? `https://${path}` : 'Invalid URL',
      },
      { status: 500 },
    );
  }
}
