import { describe, expect, it, vi } from 'vitest';
import { GitHostError } from './types';
import { hostClient, REPO_PATH } from './index';

const BASE = 'https://git.example';

const reply = (status: number, body: unknown = {}) =>
  vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

const client = (f: typeof fetch, baseUrl = BASE) => hostClient({ kind: 'gitlab', baseUrl }, 'tok', f);
const call = (f: ReturnType<typeof vi.fn>) => f.mock.calls[0] as [string, RequestInit];
const codeOf = async (p: Promise<unknown>) => (await p.catch((e) => e)) as GitHostError;

describe('gitlab host client', () => {
  it('listRepos searches projects the user can push to', async () => {
    const f = reply(200, [
      { path_with_namespace: 'g/r', name: 'r', default_branch: 'main', empty_repo: false, web_url: 'w' },
    ]);

    expect(await client(f).listRepos('a b')).toEqual([
      { path: 'g/r', name: 'r', defaultBranch: 'main', empty: false, webUrl: 'w' },
    ]);

    const [url, init] = call(f);
    expect(url).toBe(
      `${BASE}/api/v4/projects?search=a%20b&simple=true&per_page=50&order_by=last_activity_at&min_access_level=30`,
    );
    expect(new Headers(init.headers).get('PRIVATE-TOKEN')).toBe('tok');
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('getRepo encodes the path and maps null branch and 404', async () => {
    const f = reply(200, {
      path_with_namespace: 'grp/sub/repo',
      name: 'repo',
      default_branch: null,
      empty_repo: true,
      web_url: 'w',
    });

    expect(await client(f).getRepo('grp/sub/repo')).toEqual({
      path: 'grp/sub/repo',
      name: 'repo',
      defaultBranch: null,
      empty: true,
      webUrl: 'w',
    });
    expect(call(f)[0]).toBe(`${BASE}/api/v4/projects/grp%2Fsub%2Frepo`);

    expect(await client(reply(404)).getRepo('g/r')).toBeNull();
  });

  it('hasBranch asks for the one branch, name encoded; 404 is false', async () => {
    const f = reply(200, { name: 'rilis/2' });

    expect(await client(f).hasBranch('g/r', 'rilis/2')).toBe(true);
    expect(call(f)[0]).toBe(`${BASE}/api/v4/projects/g%2Fr/repository/branches/rilis%2F2`);
    expect(await client(reply(404)).hasBranch('g/r', 'x')).toBe(false);

    // `/branches/.` is the list endpoint: an array, not that branch.
    expect(await client(reply(200, [{ name: 'main' }])).hasBranch('g/r', '.')).toBe(false);
  });

  it('listNamespaces joins the namespaces with the groups the token works in, each once', async () => {
    // A group access token (Developer): `/namespaces` is empty, its group shows only under `/groups`.
    const f = vi.fn(async (url: string) =>
      Response.json(
        url.includes('/namespaces?')
          ? [
              { full_path: 'g', name: 'G', kind: 'group' },
              { full_path: 'me', name: 'Me', kind: 'user' },
            ]
          : [
              { full_path: 'g', name: 'G' },
              { full_path: 'uji', name: 'Uji' },
            ],
      ),
    );

    expect(await client(f as never).listNamespaces()).toEqual([
      { path: 'g', name: 'G', kind: 'group' },
      { path: 'me', name: 'Me', kind: 'user' },
      { path: 'uji', name: 'Uji', kind: 'group' },
    ]);
    expect(f.mock.calls.map(([url]) => url)).toEqual([
      `${BASE}/api/v4/namespaces?per_page=100`,
      `${BASE}/api/v4/groups?min_access_level=30&per_page=100`,
    ]);
  });

  it('readFile encodes the file, returns the raw body, null on 404, fails over 1 MiB', async () => {
    const f = reply(200, 'hello');

    expect(await client(f).readFile('g/r', 'main', '.rakit/run.json')).toBe('hello');
    expect(call(f)[0]).toBe(`${BASE}/api/v4/projects/g%2Fr/repository/files/.rakit%2Frun.json/raw?ref=main`);

    expect(await client(reply(404)).readFile('g/r', 'main', 'x')).toBeNull();

    const err = await codeOf(client(reply(200, 'x'.repeat(1024 * 1024 + 1))).readFile('g/r', 'main', 'x'));
    expect(err).toBeInstanceOf(GitHostError);
    expect(err.code).toBe('failed');
  });

  it('builds the clone url without credentials and the basic auth header', () => {
    const c = client(reply(200), 'https://git.example/');

    expect(c.cloneUrl('g/r')).toBe('https://git.example/g/r.git');
    expect(c.authHeader()).toBe('Authorization: Basic b2F1dGgyOnRvaw==');
  });

  it('maps 401 to auth without leaking the token', async () => {
    const err = await codeOf(client(reply(401, 'bad tok')).getRepo('g/r'));

    expect(err).toBeInstanceOf(GitHostError);
    expect(err.code).toBe('auth');
    expect(err.message).toContain('401');
    expect(err.message).not.toContain('tok');
  });

  it('maps a redirect and a rejected fetch to unreachable', async () => {
    const redirect = reply(302);
    expect((await codeOf(client(redirect).getRepo('g/r'))).code).toBe('unreachable');
    expect(redirect).toHaveBeenCalledTimes(1);

    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect((await codeOf(client(down).getRepo('g/r'))).code).toBe('unreachable');
  });

  it('createPullRequest posts the merge request and maps the answer', async () => {
    const f = reply(201, { iid: 7, web_url: 'u', state: 'opened', title: 't' });

    expect(await client(f).createPullRequest('g/r', { source: 's', target: 'main', title: 't', body: 'b' })).toEqual({
      id: '7',
      url: 'u',
      state: 'open',
      title: 't',
    });

    const [url, init] = call(f);
    expect(url).toBe(`${BASE}/api/v4/projects/g%2Fr/merge_requests`);
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(init.body as string)).toEqual({
      source_branch: 's',
      target_branch: 'main',
      title: 't',
      description: 'b',
      remove_source_branch: false,
    });
  });

  it('createPullRequest maps 409 to conflict and 404 to not-found', async () => {
    const input = { source: 's', target: 'main', title: 't', body: 'b' };

    expect((await codeOf(client(reply(409)).createPullRequest('g/r', input))).code).toBe('conflict');
    expect((await codeOf(client(reply(404)).createPullRequest('g/r', input))).code).toBe('not-found');
  });

  it('getPullRequest maps states and 404', async () => {
    const f = reply(200, { iid: 3, web_url: 'u', state: 'merged', title: 't' });

    expect(await client(f).getPullRequest('g/r', '3')).toEqual({ id: '3', url: 'u', state: 'merged', title: 't' });
    expect(call(f)[0]).toBe(`${BASE}/api/v4/projects/g%2Fr/merge_requests/3`);
    expect(await client(reply(404)).getPullRequest('g/r', '3')).toBeNull();
  });

  it('findOpenPullRequest asks for the open request of the two branches; none is null', async () => {
    const f = reply(200, [
      { iid: 11, web_url: 'fork', state: 'opened', title: 'f', source_project_id: 5, target_project_id: 2 },
      { iid: 9, web_url: 'u', state: 'opened', title: 't', source_project_id: 2, target_project_id: 2 },
    ]);

    expect(await client(f).findOpenPullRequest('g/r', { source: 'rakit/a/1', target: 'release/1.0' })).toEqual({
      id: '9',
      url: 'u',
      state: 'open',
      title: 't',
    });
    expect(call(f)[0]).toBe(
      `${BASE}/api/v4/projects/g%2Fr/merge_requests?state=opened&source_branch=rakit%2Fa%2F1&target_branch=release%2F1.0&per_page=20`,
    );
    expect(await client(reply(200, [])).findOpenPullRequest('g/r', { source: 's', target: 'main' })).toBeNull();

    const forkOnly = reply(200, [
      { iid: 11, web_url: 'fork', state: 'opened', title: 'f', source_project_id: 5, target_project_id: 2 },
    ]);
    expect(await client(forkOnly).findOpenPullRequest('g/r', { source: 's', target: 'main' })).toBeNull();
    expect((await codeOf(client(reply(403)).findOpenPullRequest('g/r', { source: 's', target: 'main' }))).code).toBe(
      'auth',
    );
  });

  it('maps a 404 on the list calls to not-found', async () => {
    expect((await codeOf(client(reply(404)).listRepos('x'))).code).toBe('not-found');
    expect((await codeOf(client(reply(404)).listNamespaces())).code).toBe('not-found');
  });

  it('maps a non-JSON 200 to failed', async () => {
    const err = await codeOf(client(reply(200, '<html>login</html>')).getRepo('g/r'));

    expect(err).toBeInstanceOf(GitHostError);
    expect(err.code).toBe('failed');
    expect(err.message).toBe('Git host sent an invalid answer');
  });

  it('refuses other host kinds', () => {
    try {
      hostClient({ kind: 'github', baseUrl: BASE }, 'tok');
      expect.unreachable();
    } catch (e) {
      expect((e as GitHostError).code).toBe('failed');
    }
  });
});

describe('REPO_PATH', () => {
  it('accepts namespaced paths', () => {
    for (const p of ['grp/repo', 'a/b/c.d-e']) {
      expect(REPO_PATH.test(p)).toBe(true);
    }
  });

  it('rejects anything else', () => {
    for (const p of ['repo', '/a/b', 'a//b', 'a/../b', 'a/b?x', '-a/b']) {
      expect(REPO_PATH.test(p)).toBe(false);
    }
  });
});
