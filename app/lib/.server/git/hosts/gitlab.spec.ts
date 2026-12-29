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

  it('resolveRef asks for the commit of the ref, name encoded; 404 is null; a non-SHA id is refused', async () => {
    const sha = 'a'.repeat(40);
    const f = reply(200, { id: sha });

    expect(await client(f).resolveRef('g/p', 'main')).toBe(sha);
    expect(call(f)[0]).toBe(`${BASE}/api/v4/projects/g%2Fp/repository/commits/main`);

    const slashed = reply(200, { id: sha });
    await client(slashed).resolveRef('g/p', 'rilis/1');
    expect(call(slashed)[0]).toBe(`${BASE}/api/v4/projects/g%2Fp/repository/commits/rilis%2F1`);

    expect(await client(reply(404)).resolveRef('g/p', 'x')).toBeNull();

    for (const body of [{ id: 'abc' }, { id: 'A'.repeat(40) }, [{ id: sha }]]) {
      expect((await codeOf(client(reply(200, body)).resolveRef('g/p', '.'))).code).toBe('failed');
    }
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

describe('gitlab pipeline and job log', () => {
  const mr = (pipeline: object | null) => ({ iid: 3, head_pipeline: pipeline });
  const pipeline = (status: string, extra: object = {}) => ({ id: 8, status, web_url: 'p', ...extra });

  /** Answers the merge request first, then the list of jobs. */
  const host = (head: object | null, jobs: object[] = []) =>
    vi.fn(async (url: RequestInfo | URL) => Response.json(String(url).includes('/jobs?') ? jobs : mr(head)));

  it('getPipelineStatus: no pipeline or no request is null', async () => {
    expect(await client(host(null)).getPipelineStatus('g/r', '3')).toBeNull();
    expect(await client(reply(404)).getPipelineStatus('g/r', '3')).toBeNull();
  });

  it('getPipelineStatus maps the pipeline status', async () => {
    const states = {
      success: 'passed',
      failed: 'failed',
      canceled: 'stopped',
      canceling: 'stopped',
      skipped: 'stopped',
      created: 'running',
      waiting_for_resource: 'running',
      preparing: 'running',
      pending: 'running',
      running: 'running',
      manual: 'running',
      scheduled: 'running',
      something_new: 'running',
    };

    for (const [status, state] of Object.entries(states)) {
      expect((await client(host(pipeline(status))).getPipelineStatus('g/r', '3'))?.state, status).toBe(state);
    }
  });

  it('getPipelineStatus lists the failed jobs that count, asking for them once', async () => {
    const f = host(pipeline('failed'), [
      { id: 1, name: 'build', stage: 'build', allow_failure: false },
      { id: 2, name: 'lint', stage: 'test', allow_failure: true },
    ]);

    expect(await client(f).getPipelineStatus('g/r', '3')).toEqual({
      id: '8',
      url: 'p',
      state: 'failed',
      failedJobs: [{ id: '1', name: 'build', stage: 'build' }],
      error: null,
    });
    expect(f.mock.calls.map((c) => c[0])).toEqual([
      `${BASE}/api/v4/projects/g%2Fr/merge_requests/3`,
      `${BASE}/api/v4/projects/g%2Fr/pipelines/8/jobs?scope[]=failed&per_page=20`,
    ]);
  });

  it('getPipelineStatus asks for no jobs unless the pipeline failed', async () => {
    const f = host(pipeline('success'));

    expect((await client(f).getPipelineStatus('g/r', '3'))?.failedJobs).toEqual([]);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("getPipelineStatus passes the host's CI file error on, cut to 2000 characters", async () => {
    const errorOf = async (text: string) =>
      (await client(host(pipeline('failed', { yaml_errors: text }))).getPipelineStatus('g/r', '3'))?.error;

    const invalid = 'jobs config should contain at least one visible job';

    expect(await errorOf(invalid)).toBe(invalid);
    expect(await errorOf('x'.repeat(5000))).toBe('x'.repeat(2000));
    expect(await errorOf('\x1b[31mbad\x1b[0m\x00 file')).toBe('bad file');
  });

  describe('a failed pipeline without jobs', () => {
    const messages = (...content: unknown[]) => ({
      data: { project: { pipeline: { errorMessages: { nodes: content.map((c) => ({ content: c })) } } } },
    });

    /** Answers the merge request, an empty list of jobs, then `graphql` for the GraphQL call. */
    const hostWith = (graphql: () => Response | Promise<Response>, head: object = pipeline('failed')) =>
      vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) =>
        String(url).endsWith('/api/graphql')
          ? graphql()
          : Response.json(String(url).includes('/jobs?') ? [] : mr(head)),
      );

    it('reads the CI file error from GraphQL, since REST leaves yaml_errors empty', async () => {
      const f = hostWith(() => Response.json(messages('jobs tes config should implement the script: keyword', 'two')));

      expect(await client(f).getPipelineStatus('g/r', '3')).toEqual({
        id: '8',
        url: 'p',
        state: 'failed',
        failedJobs: [],
        error: 'jobs tes config should implement the script: keyword\ntwo',
      });

      const [url, init] = f.mock.calls[2];
      expect(url).toBe(`${BASE}/api/graphql`);
      expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
      expect(init!.headers).toMatchObject({ 'PRIVATE-TOKEN': 'tok', 'Content-Type': 'application/json' });
      expect(JSON.parse(String(init!.body)).variables).toEqual({ path: 'g/r', id: 'gid://gitlab/Ci::Pipeline/8' });
    });

    it('cuts the messages to 2000 characters and drops control characters', async () => {
      const errorOf = async (...content: unknown[]) =>
        (await client(hostWith(() => Response.json(messages(...content)))).getPipelineStatus('g/r', '3'))?.error;

      expect(await errorOf('x'.repeat(5000))).toBe('x'.repeat(2000));
      expect(await errorOf('a\x1b[31mb\x00c\nd', 7, '')).toBe('abc\nd');
      expect(await errorOf()).toBeNull();
    });

    it('does not ask when REST already has the error', async () => {
      const f = hostWith(() => Response.json(messages('other')), pipeline('failed', { yaml_errors: 'from rest' }));

      expect((await client(f).getPipelineStatus('g/r', '3'))?.error).toBe('from rest');
      expect(f).toHaveBeenCalledTimes(2);
    });

    it('keeps the status when the messages cannot be read', async () => {
      const answers: Array<() => Response | Promise<Response>> = [
        () => new Response('nope', { status: 500 }),
        () => Response.json(messages('not for us'), { status: 500 }),
        () => new Response('{}', { status: 403 }),
        () => new Response('<html>', { status: 200 }),
        () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } }),
        () => Response.json({ data: { project: null } }),
        () => Response.json({ data: { project: { pipeline: null } } }),
        () => Response.json({ data: { project: { pipeline: { errorMessages: { nodes: 'x' } } } } }),
        () => Response.json({ errors: [{ message: 'field does not exist' }] }),
        () => Promise.reject(new TypeError('fetch failed')),
      ];

      for (const [i, graphql] of answers.entries()) {
        expect(await client(hostWith(graphql)).getPipelineStatus('g/r', '3'), String(i)).toMatchObject({
          state: 'failed',
          failedJobs: [],
          error: null,
        });
      }
    });
  });

  it('getJobLog returns the last lines, cleaned', async () => {
    const f = reply(200, 'a\r\nb\nsection_start:1700000000:step_script\r\x1b[0K\x1b[31;1mc\x1b[0m\nd\n');

    expect(await client(f).getJobLog('g/r', '42', 3)).toBe('b\nc\nd');
    expect(call(f)[0]).toBe(`${BASE}/api/v4/projects/g%2Fr/jobs/42/trace`);
    expect(await client(reply(404)).getJobLog('g/r', '42', 3)).toBeNull();
  });

  it('getJobLog drops private-mode and OSC escapes and stray control characters', async () => {
    const f = reply(200, '\x1b[?25lnpm \x1b]0;title\x07install\x1b[?25h\x08ok');

    expect(await client(f).getJobLog('g/r', '42', 3)).toBe('npm installok');
  });

  it('getJobLog reads only the last 64 KiB of a long log', async () => {
    const log = Array.from({ length: 30_000 }, (_, i) => `line ${i}`).join('\n');
    expect(log.length).toBeGreaterThan(300 * 1024);

    // in small pieces, as a network body arrives
    const body = new Blob([log]).stream().pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, out) {
          for (let i = 0; i < chunk.length; i += 1000) {
            out.enqueue(chunk.slice(i, i + 1000));
          }
        },
      }),
    );

    const tail = await client(vi.fn(async () => new Response(body))).getJobLog('g/r', '42', 100_000);

    expect(tail).toHaveLength(64 * 1024);
    expect(log.endsWith(tail!)).toBe(true);
  });

  it('getJobLog maps a body cut off by the deadline to unreachable', async () => {
    const body = new ReadableStream({
      pull: (c) => c.error(new DOMException('The operation timed out', 'TimeoutError')),
    });

    const f = vi.fn(async () => new Response(body));

    expect((await codeOf(client(f).getJobLog('g/r', '42', 3))).code).toBe('unreachable');
  });

  it('maps a 403 on either call to auth', async () => {
    expect((await codeOf(client(reply(403)).getPipelineStatus('g/r', '3'))).code).toBe('auth');
    expect((await codeOf(client(reply(403)).getJobLog('g/r', '42', 3))).code).toBe('auth');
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
