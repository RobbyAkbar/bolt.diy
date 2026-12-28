import { GitHostError, type GitHostClient, type HostNamespace, type HostPullRequest, type HostRepo } from './types';

const MAX_FILE_BYTES = 1024 * 1024;
const PR_STATE = { opened: 'open', locked: 'open', merged: 'merged', closed: 'closed' } as const;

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

export function gitlabClient(baseUrl: string, token: string, doFetch: typeof fetch): GitHostClient {
  const root = baseUrl.replace(/\/+$/, '');
  const project = (path: string) => `/projects/${encodeURIComponent(path)}`;

  // Messages carry the HTTP status only: never the token, never the response body.
  async function send(path: string, init: RequestInit = {}): Promise<Response> {
    let res: Response;

    try {
      res = await doFetch(`${root}/api/v4${path}`, {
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
  };
}
