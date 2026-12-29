import {
  GitHostError,
  type GitHostClient,
  type HostNamespace,
  type HostPipeline,
  type HostPullRequest,
  type HostRepo,
} from './types';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 64 * 1024;
const PR_STATE = { opened: 'open', locked: 'open', merged: 'merged', closed: 'closed' } as const;

// every status not listed is still on its way
const PIPELINE_STATE: Record<string, HostPipeline['state']> = {
  success: 'passed',
  failed: 'failed',
  canceled: 'stopped',
  canceling: 'stopped',
  skipped: 'stopped',
};

type GlProject = {
  path_with_namespace: string;
  name: string;
  default_branch: string | null;
  empty_repo: boolean;
  web_url: string;
};
type GlMergeRequest = {
  iid: number;
  web_url: string;
  state: keyof typeof PR_STATE;
  title: string;
  source_project_id?: number;
  target_project_id?: number;
};

type GlPipeline = { id: number; status: string; web_url: string; yaml_errors?: string | null };
type GlJob = { id: number; name: string; stage: string; allow_failure: boolean };

const toRepo = (p: GlProject): HostRepo => ({
  path: p.path_with_namespace,
  name: p.name,
  defaultBranch: p.default_branch,
  empty: p.empty_repo,
  webUrl: p.web_url,
});

const toPullRequest = (m: GlMergeRequest): HostPullRequest => ({
  id: String(m.iid),
  url: m.web_url,
  state: PR_STATE[m.state] ?? 'open',
  title: m.title,
});

/** Host text without terminal escapes and control characters; line breaks stay. */
const plain = (text: string) =>
  text
    .replace(/\r\n?/g, '\n')
    .replace(/\x1b\][^\x07\x1b\n]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f]/g, '')

    // a section marker takes its line break with it, or it would leave an empty line behind
    .replace(/section_(start|end):\d+:\S*\n?/g, '');

export function gitlabClient(baseUrl: string, token: string, doFetch: typeof fetch): GitHostClient {
  const root = baseUrl.replace(/\/+$/, '');
  const project = (path: string) => `/projects/${encodeURIComponent(path)}`;

  // Messages carry the HTTP status only: never the token, never the response body.
  async function send(path: string, init: RequestInit = {}, api = '/api/v4'): Promise<Response> {
    let res: Response;

    try {
      res = await doFetch(`${root}${api}${path}`, {
        ...init,
        headers: { 'PRIVATE-TOKEN': token, ...init.headers },
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new GitHostError('Git host is unreachable', 'unreachable');
    }

    // a Worker's fetch answers a manual redirect with an opaque status 0
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new GitHostError(`Git host redirected (HTTP ${res.status})`, 'unreachable');
    }

    return res;
  }

  async function json<T>(res: Response): Promise<T> {
    try {
      return (await res.json()) as T;
    } catch {
      throw new GitHostError('Git host sent an invalid answer', 'failed');
    }
  }

  /** Returns null on 404 when `nullOn404`, otherwise maps every non-2xx status to a GitHostError. */
  async function request(path: string, init: RequestInit | undefined, nullOn404: false): Promise<Response>;
  async function request(path: string, init?: RequestInit, nullOn404?: boolean): Promise<Response | null>;
  async function request(path: string, init?: RequestInit, nullOn404 = true): Promise<Response | null> {
    const res = await send(path, init);

    if (res.ok) {
      return res;
    }

    if (res.status === 404 && nullOn404) {
      return null;
    }

    const message = `Git host answered HTTP ${res.status}`;

    if (res.status === 401 || res.status === 403) {
      throw new GitHostError(message, 'auth');
    }

    throw new GitHostError(message, res.status === 404 ? 'not-found' : res.status === 409 ? 'conflict' : 'failed');
  }

  /** The body's last 64 KiB; the request's deadline bounds this read too. */
  async function tail(res: Response): Promise<string> {
    const chunks: Uint8Array<ArrayBuffer>[] = [];

    let size = 0;

    try {
      const reader = res.body?.getReader();

      for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
        chunks.push(part.value as Uint8Array<ArrayBuffer>);
        size += part.value.length;

        while (size - chunks[0].length >= MAX_LOG_BYTES) {
          size -= chunks.shift()!.length;
        }
      }
    } catch {
      throw new GitHostError('Git host is unreachable', 'unreachable');
    }

    return new Blob(chunks).slice(-MAX_LOG_BYTES).text();
  }

  /**
   * The messages of a pipeline that never got jobs (an invalid CI file). GitLab leaves `yaml_errors` empty in REST,
   * so they are read from GraphQL. Null on any failure: the status is worth more than its explanation.
   */
  async function configErrors(path: string, pipelineId: number): Promise<string | null> {
    type Answer = { data?: { project?: { pipeline?: { errorMessages?: { nodes?: Array<{ content?: unknown }> } } } } };

    try {
      const res = await send(
        '/graphql',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query:
              'query($path: ID!, $id: CiPipelineID!) { project(fullPath: $path) { pipeline(id: $id) { errorMessages { nodes { content } } } } }',
            variables: { path, id: `gid://gitlab/Ci::Pipeline/${pipelineId}` },
          }),
        },
        '/api',
      );

      const nodes = res.ok ? (await json<Answer>(res)).data?.project?.pipeline?.errorMessages?.nodes : undefined;

      return (nodes ?? []).flatMap((n) => (typeof n.content === 'string' && n.content ? [n.content] : [])).join('\n');
    } catch {
      return null;
    }
  }

  return {
    async listRepos(q) {
      const res = await request(
        `/projects?search=${encodeURIComponent(q)}&simple=true&per_page=50&order_by=last_activity_at&min_access_level=30`,
        undefined,
        false,
      );

      return (await json<GlProject[]>(res)).map(toRepo);
    },

    async getRepo(path) {
      const res = await request(project(path));

      return res && toRepo(await json<GlProject>(res));
    },

    async hasBranch(path, branch) {
      const res = await request(`${project(path)}/repository/branches/${encodeURIComponent(branch)}`);

      // The name is compared: `.` resolves to the list of branches, which answers 200 too.
      return res !== null && (await json<{ name?: unknown }>(res)).name === branch;
    },

    async resolveRef(path, ref) {
      const res = await request(`${project(path)}/repository/commits/${encodeURIComponent(ref)}`);

      if (!res) {
        return null;
      }

      const { id } = await json<{ id?: unknown }>(res);

      if (typeof id !== 'string' || !/^[0-9a-f]{40}$/.test(id)) {
        throw new GitHostError('Git host sent an invalid answer', 'failed');
      }

      return id;
    },

    async listNamespaces() {
      type Row = { full_path: string; name: string; kind?: HostNamespace['kind'] };

      /*
       * `/namespaces` holds only where the token may create projects (its own namespace, groups it maintains): none
       * for a group access token with the Developer role. `/groups` adds the groups it works in (Developer and up,
       * as `listRepos`).
       */
      const [own, groups] = await Promise.all(
        ['/namespaces?per_page=100', '/groups?min_access_level=30&per_page=100'].map(async (path) =>
          json<Row[]>(await request(path, undefined, false)),
        ),
      );

      const seen = new Map<string, HostNamespace>();

      for (const n of [...own, ...groups]) {
        if (!seen.has(n.full_path)) {
          seen.set(n.full_path, { path: n.full_path, name: n.name, kind: n.kind ?? 'group' });
        }
      }

      return [...seen.values()];
    },

    async readFile(path, ref, file) {
      const res = await request(
        `${project(path)}/repository/files/${encodeURIComponent(file)}/raw?ref=${encodeURIComponent(ref)}`,
      );

      if (!res) {
        return null;
      }

      const bytes = await res.arrayBuffer();

      if (bytes.byteLength > MAX_FILE_BYTES) {
        throw new GitHostError('File is larger than 1 MiB', 'failed');
      }

      return new TextDecoder().decode(bytes);
    },

    cloneUrl: (path) => `${root}/${path}.git`,

    authHeader: () => `Authorization: Basic ${btoa(`oauth2:${token}`)}`,

    async createPullRequest(path, input) {
      const res = await request(
        `${project(path)}/merge_requests`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            source_branch: input.source,
            target_branch: input.target,
            title: input.title,
            description: input.body,
            remove_source_branch: false,
          }),
        },
        false,
      );

      return toPullRequest(await json<GlMergeRequest>(res));
    },

    async getPullRequest(path, id) {
      const res = await request(`${project(path)}/merge_requests/${encodeURIComponent(id)}`);

      return res && toPullRequest(await json<GlMergeRequest>(res));
    },

    async findOpenPullRequest(path, input) {
      const query = `state=opened&source_branch=${encodeURIComponent(input.source)}&target_branch=${encodeURIComponent(input.target)}&per_page=20`;

      const list = await json<GlMergeRequest[]>(
        await request(`${project(path)}/merge_requests?${query}`, undefined, false),
      );

      // A fork may have a branch of the same name with its own request into this project.
      const own = list.find((m) => m.source_project_id === m.target_project_id);

      return own ? toPullRequest(own) : null;
    },

    async getPipelineStatus(path, prId) {
      const res = await request(`${project(path)}/merge_requests/${encodeURIComponent(prId)}`);
      const head = res && (await json<{ head_pipeline?: GlPipeline | null }>(res)).head_pipeline;

      if (!head) {
        return null;
      }

      const state = PIPELINE_STATE[head.status] ?? 'running';

      let jobs: GlJob[] = [];

      if (state === 'failed') {
        const url = `${project(path)}/pipelines/${encodeURIComponent(String(head.id))}/jobs?scope[]=failed&per_page=20`;
        jobs = await json<GlJob[]>(await request(url, undefined, false));
      }

      // An invalid CI file fails the pipeline before any job exists.
      const error = head.yaml_errors || (state === 'failed' && !jobs.length ? await configErrors(path, head.id) : null);

      return {
        id: String(head.id),
        url: head.web_url,
        state,
        failedJobs: jobs
          .filter((j) => !j.allow_failure)
          .map((j) => ({ id: String(j.id), name: j.name, stage: j.stage })),
        error: (error && plain(error).slice(0, 2000)) || null,
      };
    },

    async getJobLog(path, jobId, tailLines) {
      const res = await request(`${project(path)}/jobs/${encodeURIComponent(jobId)}/trace`);

      if (!res) {
        return null;
      }

      const lines = plain(await tail(res)).split('\n');

      while (lines.at(-1) === '') {
        lines.pop();
      }

      return lines.slice(-tailLines).join('\n');
    },
  };
}
