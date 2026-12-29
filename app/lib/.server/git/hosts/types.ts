export type GitHostKind = 'gitlab';
export type HostRepo = { path: string; name: string; defaultBranch: string | null; empty: boolean; webUrl: string };
export type HostNamespace = { path: string; name: string; kind: 'group' | 'user' };
export type HostPullRequest = { id: string; url: string; state: 'open' | 'merged' | 'closed'; title: string };

export type HostPipeline = {
  id: string;
  url: string;
  state: 'running' | 'passed' | 'failed' | 'stopped';

  /** Failed jobs that count (allow_failure left out), at most 20, in the host's order. */
  failedJobs: { id: string; name: string; stage: string }[];

  /** The host's reason when the pipeline failed before any job ran (an invalid CI file); else null. Cut to 2000 chars. */
  error: string | null;
};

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

  /** The full 40-hex commit SHA that a branch, tag or SHA names; null = 404. */
  resolveRef(path: string, ref: string): Promise<string | null>;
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

  /** The pipeline of the request's newest commit; null = the request or its pipeline does not exist. */
  getPipelineStatus(path: string, prId: string): Promise<HostPipeline | null>;

  /** The last `tailLines` lines of a job log, read from at most its last 64 KiB, cleaned; null = 404. */
  getJobLog(path: string, jobId: string, tailLines: number): Promise<string | null>;
}
