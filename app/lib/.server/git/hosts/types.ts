export type GitHostKind = 'gitlab';
export type HostRepo = { path: string; name: string; defaultBranch: string | null; empty: boolean; webUrl: string };
export type HostNamespace = { path: string; name: string; kind: 'group' | 'user' };
export type HostPullRequest = { id: string; url: string; state: 'open' | 'merged' | 'closed'; title: string };

export class GitHostError extends Error {
  constructor(
    message: string,
    readonly code: 'auth' | 'not-found' | 'unreachable' | 'conflict' | 'failed',
  ) {
    super(message);
  }
}

export interface GitHostClient {
  /** At most 50. */
  listRepos(q: string): Promise<HostRepo[]>;

  /** null = 404. */
  getRepo(path: string): Promise<HostRepo | null>;
  hasBranch(path: string, branch: string): Promise<boolean>;
  listNamespaces(): Promise<HostNamespace[]>;

  /** null = 404; a body over 1 MiB is a GitHostError 'failed'. */
  readFile(path: string, ref: string, file: string): Promise<string | null>;

  /** `${baseUrl}/${path}.git`, never with credentials. */
  cloneUrl(path: string): string;

  /** One header line for git over HTTP. */
  authHeader(): string;
  createPullRequest(
    path: string,
    input: { source: string; target: string; title: string; body: string },
  ): Promise<HostPullRequest>;
  getPullRequest(path: string, id: string): Promise<HostPullRequest | null>;

  /** The open request from `source` into `target`, if the host has one. */
  findOpenPullRequest(path: string, input: { source: string; target: string }): Promise<HostPullRequest | null>;
}
