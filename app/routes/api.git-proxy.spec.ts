import { createStaticHandler, RouterContextProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { action, isAllowedGitHost, loader } from './api.git-proxy.$';
import { migrate } from '~/lib/.server/db/migrations';
import { createGitHost } from '~/lib/.server/git/store';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const { queryRoute } = createStaticHandler([{ path: '/api/git-proxy/*', loader, action }]);

const fetchMock = Object.assign(vi.fn(), { responses: [] as Response[] });

let logSpy: ReturnType<typeof vi.spyOn>;

function call(method: string, path: string, env: Record<string, unknown>, headers: Record<string, string>) {
  const request = new Request(`http://localhost${path}`, { method, headers });
  const requestContext = Object.assign(new RouterContextProvider(), { cloudflare: { env } });

  return queryRoute(request, { requestContext }) as Promise<Response>;
}

const get = (path: string, env: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  call('GET', path, env, headers);
const post = (path: string, env: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  call('POST', path, env, headers);

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('isAllowedGitHost', () => {
  const list = ['github.com', 'gitlab.com'];
  it.each(['github.com', 'GitHub.com', 'github.com.'])('%s → true', (h) =>
    expect(isAllowedGitHost(h, list)).toBe(true),
  );
  it.each([
    'github.com:8443',
    'github.com@169.254.169.254',
    '169.254.169.254',
    '[::1]',
    'evil.github.com',
    'github.com.evil.example',
    '',
  ])('%s → false', (h) => expect(isAllowedGitHost(h, list)).toBe(false));
});

describe('/api/git-proxy', () => {
  it('host outside the list → 403, fetch not called', async () => {
    const res = await get('/api/git-proxy/evil.example/a/b.git/info/refs');
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('github.com → forwards to https://github.com/... with the full query', async () => {
    fetchMock.mockResolvedValueOnce(new Response('ok'));
    await get('/api/git-proxy/github.com/a/b.git/info/refs?service=git-upload-pack');
    expect(fetchMock.mock.calls[0][0]).toBe('https://github.com/a/b.git/info/refs?service=git-upload-pack');
    expect(fetchMock.mock.calls[0][1].redirect).toBe('manual');
  });
  it.each(['', '   '])('empty or blank GIT_PROXY_ALLOWED_HOSTS (%j) falls back to the default hosts', async (value) => {
    const env = { GIT_PROXY_ALLOWED_HOSTS: value };
    fetchMock.mockResolvedValueOnce(new Response('ok'));
    expect((await get('/api/git-proxy/github.com/a/b', env)).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await get('/api/git-proxy/evil.example/a/b', env)).status).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('empty entries in GIT_PROXY_ALLOWED_HOSTS are ignored', async () => {
    const env = { GIT_PROXY_ALLOWED_HOSTS: 'git.corp.local,,' };
    fetchMock.mockResolvedValueOnce(new Response('ok'));
    expect((await get('/api/git-proxy/git.corp.local/a/b', env)).status).toBe(200);
    expect((await get('/api/git-proxy/github.com/a/b', env)).status).toBe(403);
    expect((await get('/api/git-proxy//a/b', env)).status).not.toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('GIT_PROXY_ALLOWED_HOSTS replaces the default list', async () => {
    const env = { GIT_PROXY_ALLOWED_HOSTS: 'git.corp.local' };
    expect((await get('/api/git-proxy/github.com/a/b', env)).status).toBe(403);
    fetchMock.mockResolvedValueOnce(new Response('ok'));
    expect((await get('/api/git-proxy/git.corp.local/a/b', env)).status).toBe(200);
  });
  it('redirect to an allowed host is followed (max 3 hops)', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { Location: 'https://github.com/new/b' } }))
      .mockResolvedValueOnce(new Response('ok'));
    expect((await get('/api/git-proxy/github.com/old/b')).status).toBe(200);
    expect(fetchMock.mock.calls[1][0]).toBe('https://github.com/new/b');
  });
  it.each(['https://evil.example/x', 'http://github.com/x', 'http://10.0.0.5/x'])(
    'redirect to %s → 502, not followed',
    async (location) => {
      fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: location } }));
      expect((await get('/api/git-proxy/github.com/a/b')).status).toBe(502);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
  describe('redirect handling', () => {
    const auth = { Authorization: 'Basic abc' };
    const env = { GIT_PROXY_ALLOWED_HOSTS: 'github.com,gitlab.com' };

    const redirect = (location?: string) =>
      new Response(null, { status: 302, headers: location ? { Location: location } : {} });

    // the proxy mutates one Headers object between hops, so record the value at call time
    const sentAuth: Array<string | null> = [];

    beforeEach(() => {
      sentAuth.length = 0;
      fetchMock.responses.length = 0;
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
        sentAuth.push(new Headers(init.headers).get('authorization'));

        return fetchMock.responses.shift() ?? new Response('ok');
      });
    });

    it('cross-host redirect drops Authorization; the first request carries it', async () => {
      fetchMock.responses.push(redirect('https://gitlab.com/x'));
      expect((await get('/api/git-proxy/github.com/a/b', env, auth)).status).toBe(200);
      expect(sentAuth).toEqual(['Basic abc', null]);
    });
    it('same-host redirect keeps Authorization', async () => {
      fetchMock.responses.push(redirect('https://github.com/new/b'));
      await get('/api/git-proxy/github.com/a/b', env, auth);
      expect(sentAuth).toEqual(['Basic abc', 'Basic abc']);
    });
    it('four consecutive redirects → 502 after 4 fetches', async () => {
      for (let i = 0; i < 4; i++) {
        fetchMock.responses.push(redirect(`https://github.com/r${i}`));
      }

      expect((await get('/api/git-proxy/github.com/a/b', env, auth)).status).toBe(502);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });
    it('redirect to a host with a port → 502, one fetch', async () => {
      fetchMock.responses.push(redirect('https://github.com:8443/x'));
      expect((await get('/api/git-proxy/github.com/a/b', env, auth)).status).toBe(502);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    it('redirect without Location → 502, one fetch', async () => {
      fetchMock.responses.push(redirect());
      expect((await get('/api/git-proxy/github.com/a/b', env, auth)).status).toBe(502);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
  it('redirect on POST → 502', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: 'https://github.com/x' } }));
    expect((await post('/api/git-proxy/github.com/a/b.git/git-upload-pack')).status).toBe(502);
  });
  it('never writes request headers to the log', async () => {
    fetchMock.mockResolvedValueOnce(new Response('ok'));
    await get('/api/git-proxy/github.com/a/b', {}, { Authorization: 'Basic c2VjcmV0' });
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain('c2VjcmV0');
  });
});

describe('/api/git-proxy with a company git host', () => {
  const serverEnv = (db: D1Database) => ({
    AUTH_USER_HEADER: 'X-Auth-User',
    USAGE_DB: db,
    HISTORY_BLOBS: {} as R2Bucket,
  });

  it('answers 404 before any upstream fetch once a host exists; unchanged without one', async () => {
    const db = createTestD1();
    await migrate(db);
    fetchMock.mockResolvedValue(new Response('ok'));

    expect((await get('/api/git-proxy/github.com/x', serverEnv(db))).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const mk = (await loadMasterKey({
      cloudflare: { env: { SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64') } },
    }))!;
    await createGitHost(db, mk, {
      kind: 'gitlab',
      name: 'corp',
      baseUrl: 'https://git.corp.example',
      allowUserTokens: false,
      defaultNamespace: null,
      token: 'glpat-abcdefgh1234',
    });

    const res = await get('/api/git-proxy/github.com/x', serverEnv(db));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
