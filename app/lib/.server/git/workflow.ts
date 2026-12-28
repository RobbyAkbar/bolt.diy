import { noteUserToken, resolveGitAuth } from './auth';
import { describeSave } from './commit-message';
import { hostClient } from './hosts';
import { GitHostError, type HostPipeline } from './hosts/types';
import { getGitHost } from './store';
import { isBaseBranch, WORK_BRANCH } from './validate';
import { audit } from '~/lib/.server/org/audit';
import type { SessionUser } from '~/lib/.server/org/auth';
import type { ProjectEnv } from '~/lib/.server/projects/access';
import { getProject, updateProjectGit, type Project } from '~/lib/.server/projects/store';
import { callRuntime, RuntimeError } from '~/lib/.server/runtime/client';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import type { UsageContext } from '~/lib/.server/usage/identity';

export function gitAuthor(user: SessionUser): { name: string; email: string } {
  return {
    name: user.name.slice(0, 100),
    email: (user.email ?? `${user.subject}@rakit.invalid`).slice(0, 100),
  };
}

export type RepoView = {
  connected: boolean;
  host: { id: string; name: string } | null;
  repoPath: string | null;
  baseBranch: string | null;
  workBranch: string | null;
  cycle: number;
  pr: { id: string; url: string; state: 'open' | 'merged' | 'closed' } | null;
  canPublish: boolean;
  git: {
    initialized: boolean;
    head: string | null;
    dirty: boolean;
    branch: string | null;
    merging: boolean;
    conflicts: string[];
  } | null;
};

export class RepoFlowError extends Error {
  constructor(
    readonly status: 400 | 403 | 409 | 502 | 503,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

type Remote = { url: string; authHeader: string };

/** One git request in the project's sandbox. Runtime text is forwarded only with a refusal `code`; never otherwise. */
async function git<T>(
  env: ProjectEnv,
  context: UsageContext,
  req: { op: string } & Record<string, unknown>,
): Promise<T> {
  const timeout = ['clone', 'fetch', 'push'].includes(req.op) ? 310_000 : req.op === 'commit' ? 100_000 : undefined;

  try {
    return await callRuntime<T>(
      context,
      `/runtime/internal/sandboxes/${encodeURIComponent(env.project.sandboxId)}/git`,
      req,
      timeout,
    );
  } catch (e) {
    if (e instanceof RuntimeError && e.status === 409) {
      const code = e.body?.code;

      if (typeof code === 'string') {
        throw new RepoFlowError(
          409,
          code,
          e.message,
          Array.isArray(e.body?.findings) ? { findings: e.body.findings } : undefined,
        );
      }

      throw new RepoFlowError(409, 'not-running', 'Workspace is not running');
    }

    if (e instanceof RuntimeError && e.status === 400) {
      throw new RepoFlowError(400, 'invalid', e.message);
    }

    console.error('[git] runtime call failed', e instanceof RuntimeError ? e.status : 'unreachable');
    throw new RepoFlowError(503, 'unavailable', 'Runtime unavailable');
  }
}

function connected(project: Project): Project & { gitHostId: string; repoPath: string; baseBranch: string } {
  if (!project.gitHostId || !project.repoPath || !project.baseBranch) {
    throw new RepoFlowError(400, 'not-connected', 'Project has no repository');
  }

  if (!isBaseBranch(project.baseBranch)) {
    throw new RepoFlowError(400, 'bad-base', 'Invalid base branch');
  }

  return project as never;
}

async function authedRemote(env: ProjectEnv, context: UsageContext, purpose: 'read' | 'write') {
  const project = connected(env.project);
  const host = await getGitHost(env.db, project.gitHostId, await loadMasterKey(context));

  if (!host) {
    throw new RepoFlowError(409, 'no-host', 'Git host not found');
  }

  const auth = await resolveGitAuth(env, context, host, purpose);

  if (!auth) {
    throw new RepoFlowError(503, 'no-token', 'No usable token for the git host');
  }

  const client = hostClient(host, auth.token);

  const remote: Remote = { url: client.cloneUrl(project.repoPath), authHeader: client.authHeader() };

  return { remote, client, source: auth.source, project };
}

async function remoteOf(env: ProjectEnv, context: UsageContext): Promise<Remote> {
  return (await authedRemote(env, context, 'read')).remote;
}

export async function repoView(env: ProjectEnv, context: UsageContext): Promise<RepoView> {
  const project = (await getProject(env.db, env.project.id)) ?? env.project;
  const host = project.gitHostId ? await getGitHost(env.db, project.gitHostId, await loadMasterKey(context)) : null;

  let status: RepoView['git'] = null;

  try {
    const { op: _op, ...rest } = await git<{ op: string } & NonNullable<RepoView['git']>>(env, context, {
      op: 'status',
    });
    status = rest;
  } catch (e) {
    if (!(e instanceof RepoFlowError)) {
      throw e;
    }
  }

  return {
    connected: !!project.repoPath,
    host: host ? { id: host.id, name: host.name } : null,
    repoPath: project.repoPath,
    baseBranch: project.baseBranch,
    workBranch: project.workBranch,
    cycle: project.cycle,
    pr:
      project.prId && project.prUrl && project.prState
        ? { id: project.prId, url: project.prUrl, state: project.prState }
        : null,
    canPublish: env.user.role === 'admin' || env.user.role === 'developer',
    git: status,
  };
}

async function savePoint(env: ProjectEnv, context: UsageContext, request: Request, fallback: string) {
  const message = await describeSave(env, context, request, fallback);

  // Nothing to commit answers { committed: false }: success.
  await git(env, context, { op: 'commit', message, author: gitAuthor(env.user) });
}

export async function startCycle(env: ProjectEnv, context: UsageContext, request: Request): Promise<void> {
  const project = connected(env.project);

  if (project.prState === 'open') {
    throw new RepoFlowError(409, 'pr-open', 'A merge request is still open');
  }

  const remote = await remoteOf(env, context);
  const cycle = project.cycle + 1;
  const name = `rakit/${project.slug.slice(0, 63)}/${cycle}`;

  if (!WORK_BRANCH.test(name)) {
    throw new RepoFlowError(400, 'bad-branch', 'Invalid work branch name');
  }

  // No work branch yet means a fresh clone: a save point would only commit untracked files onto the local base.
  if (project.workBranch) {
    await savePoint(env, context, request, 'Titik simpan sebelum siklus baru');
  }

  await git(env, context, { op: 'fetch', remote, base: project.baseBranch });
  await git(env, context, { op: 'branch', name, base: project.baseBranch });
  await updateProjectGit(env.db, project.id, { workBranch: name, cycle, prId: null, prUrl: null, prState: null });
}

/** `replace` empties the workspace first: only for a project whose code was never taken, so no work branch is lost. */
export async function cloneRepo(
  env: ProjectEnv,
  context: UsageContext,
  request: Request,
  replace = false,
): Promise<void> {
  const project = connected(env.project);

  if (replace && project.workBranch) {
    throw new RepoFlowError(409, 'already-cloned', 'The repository code is already in the workspace');
  }

  const remote = await remoteOf(env, context);

  await git(env, context, { op: 'clone', remote, base: project.baseBranch, ...(replace ? { replace: true } : {}) });
  await startCycle(env, context, request);
}

export async function syncBase(
  env: ProjectEnv,
  context: UsageContext,
  request: Request,
  onConflict: 'keep' | 'abort',
): Promise<{ merged: boolean; conflicts: string[] }> {
  const project = connected(env.project);
  const remote = await remoteOf(env, context);

  await savePoint(env, context, request, 'Titik simpan sebelum memperbarui dari induk');
  await git(env, context, { op: 'fetch', remote, base: project.baseBranch });

  const out = await git<{ merged: boolean; conflicts: string[] }>(env, context, {
    op: 'merge',
    base: project.baseBranch,
    author: gitAuthor(env.user),
    onConflict,
  });

  return { merged: out.merged, conflicts: out.conflicts };
}

export async function mergeStep(env: ProjectEnv, context: UsageContext, op: 'merge-continue' | 'merge-abort') {
  connected(env.project);
  await git(env, context, op === 'merge-continue' ? { op, author: gitAuthor(env.user) } : { op });
}

/** Host failures keep a fixed message: the host's own text is never forwarded. */
function hostFailure(e: unknown, source: 'user' | 'service'): unknown {
  if (!(e instanceof GitHostError)) {
    return e;
  }

  if (e.code === 'auth') {
    return new RepoFlowError(409, 'auth', 'Git host refused the token', { tokenSource: source });
  }

  if (e.code === 'conflict') {
    return new RepoFlowError(409, 'pr-exists', 'A merge request for this branch already exists');
  }

  return e.code === 'unreachable'
    ? new RepoFlowError(503, 'host-unreachable', 'Git host unreachable')
    : new RepoFlowError(502, 'host-failed', 'Git host request failed');
}

/**
 * A push refused as not fast-forward: the host's copy of the work branch holds commits the workspace lacks (history
 * rewritten here, or a commit added there). They are merged into the workspace, never overwritten, and nothing is
 * sent: the merge may bring back what was removed here, so the user looks first and sends again. Always throws.
 */
async function takeHostBranch(
  env: ProjectEnv,
  context: UsageContext,
  remote: Remote,
  branch: string,
  rejected: RepoFlowError,
): Promise<never> {
  const before = await git<{ branch: string | null; head: string | null }>(env, context, { op: 'status' });

  // Only the work branch itself is brought up to date: a branch checked out by hand keeps its refusal.
  if (before.branch !== branch) {
    throw rejected;
  }

  try {
    await git(env, context, { op: 'fetch', remote, base: branch });
  } catch (e) {
    // The host has no such branch: the refusal has another cause (a protected name), and stays what it was.
    throw e instanceof RepoFlowError && e.code === 'no-base' ? rejected : e;
  }

  const out = await git<{ merged: boolean; conflicts: string[]; head: string }>(env, context, {
    op: 'merge',
    base: branch,
    author: gitAuthor(env.user),
    onConflict: 'keep',
  });

  if (!out.merged) {
    throw new RepoFlowError(409, 'host-ahead', 'The work branch on the host conflicts with the workspace', {
      conflicts: out.conflicts,
    });
  }

  // Nothing came in: the host is not ahead, it refused for a reason of its own.
  if (out.head === before.head) {
    throw rejected;
  }

  throw new RepoFlowError(409, 'host-merged', 'Changes on the host were merged into the workspace; nothing was sent');
}

/**
 * What the hint after a secrets refusal measures the unsent commits against: the host's copy of the work branch
 * (fetched now, so the name exists in the workspace), or the base when the branch was never sent. The hint resets to
 * the common ancestor with it, never to its head: the host may hold commits the workspace has not merged.
 */
async function unsentFrom(env: ProjectEnv, context: UsageContext, remote: Remote, branch: string, base: string) {
  return git(env, context, { op: 'fetch', remote, base: branch }).then(
    () => `origin/${branch}`,
    () => `origin/${base}`,
  );
}

export async function publish(
  env: ProjectEnv,
  context: UsageContext,
  request: Request,
  input: { title: string; description: string },
): Promise<{ prUrl: string; created: boolean; adopted?: true }> {
  if (env.user.role !== 'admin' && env.user.role !== 'developer') {
    throw new RepoFlowError(403, 'forbidden', 'Forbidden');
  }

  const project = connected(env.project);
  const branch = project.workBranch;

  if (!branch) {
    throw new RepoFlowError(409, 'no-branch', 'No work branch yet');
  }

  if (!WORK_BRANCH.test(branch) || branch === project.baseBranch) {
    throw new RepoFlowError(400, 'bad-branch', 'Invalid work branch name');
  }

  const { remote: readRemote } = await authedRemote(env, context, 'read');
  const { remote, client, source } = await authedRemote(env, context, 'write');

  const entry = { targetType: 'project', targetId: project.id, projectId: project.id };

  // A send the host refused for its token is on record, and the user's own token is marked for the Repo page.
  const refusedToken = async (by = source) => {
    await audit(env, request, {
      ...entry,
      action: 'project.send_refused',
      detail: { branch, reason: 'auth', tokenSource: by },
    });

    if (by === 'user') {
      await noteUserToken(env, project.gitHostId, true);
    }
  };

  // Reads use the service token: a refusal there is that token's, never the user's.
  const readRefused = async (e: unknown): Promise<never> => {
    if (e instanceof RepoFlowError && e.code === 'auth') {
      await refusedToken('service');
    }

    throw e;
  };

  await savePoint(env, context, request, 'Titik simpan sebelum dikirim');
  await git(env, context, { op: 'fetch', remote: readRemote, base: project.baseBranch }).catch(readRefused);

  const merged = await git<{ merged: boolean; conflicts: string[] }>(env, context, {
    op: 'merge',
    base: project.baseBranch,
    author: gitAuthor(env.user),
    onConflict: 'abort',
  });

  if (!merged.merged) {
    throw new RepoFlowError(409, 'conflict', 'Base branch conflicts with the work branch', {
      conflicts: merged.conflicts,
    });
  }

  let pushed: { head: string };

  try {
    pushed = await git<{ head: string }>(env, context, { op: 'push', remote, base: project.baseBranch, branch });
  } catch (e) {
    if (!(e instanceof RepoFlowError)) {
      throw e;
    }

    if (e.code === 'auth') {
      await refusedToken();
      throw new RepoFlowError(409, 'auth', e.message, { tokenSource: source });
    }

    if (e.code === 'rejected') {
      await takeHostBranch(env, context, readRemote, branch, e).catch(readRefused);
    }

    if (e.code === 'secrets') {
      throw new RepoFlowError(409, 'secrets', e.message, {
        ...e.extra,
        resetRef: await unsentFrom(env, context, readRemote, branch, project.baseBranch),
      });
    }

    throw e;
  }

  if (source === 'user') {
    await noteUserToken(env, project.gitHostId, false);
  }

  if (project.prState === 'open' && project.prUrl) {
    await audit(env, request, {
      ...entry,
      action: 'project.pushed',
      detail: { branch, head: pushed.head, tokenSource: source },
    });

    return { prUrl: project.prUrl, created: false };
  }

  const body =
    `${input.description}\n\n---\nDiajukan lewat RakIT oleh ${env.user.name}.\n` +
    `Proyek: ${project.name}\nBranch: ${branch} → ${project.baseBranch}`;

  try {
    const pr = await client.createPullRequest(project.repoPath, {
      source: branch,
      target: project.baseBranch,
      title: input.title,
      body,
    });

    await updateProjectGit(env.db, project.id, { prId: pr.id, prUrl: pr.url, prState: 'open' });
    await audit(env, request, {
      ...entry,
      action: 'project.pr_opened',
      detail: { prId: pr.id, branch, tokenSource: source },
    });

    return { prUrl: pr.url, created: true };
  } catch (e) {
    /*
     * The host already has a request for this branch (opened there, or by a publish whose answer was lost): it is
     * this project's, since only RakIT pushes `rakit/<slug>/<n>`.
     */
    const existing =
      e instanceof GitHostError && e.code === 'conflict'
        ? await client
            .findOpenPullRequest(project.repoPath, { source: branch, target: project.baseBranch })
            .catch(() => null)
        : null;

    if (!existing) {
      const failure = hostFailure(e, source);

      if (failure instanceof RepoFlowError && failure.code === 'auth') {
        await refusedToken();
      }

      throw failure;
    }

    await updateProjectGit(env.db, project.id, { prId: existing.id, prUrl: existing.url, prState: 'open' });
    await audit(env, request, {
      ...entry,
      action: 'project.pr_adopted',
      detail: { prId: existing.id, branch, tokenSource: source },
    });

    return { prUrl: existing.url, created: false, adopted: true };
  }
}

export type PipelineView = { state: HostPipeline['state'] | 'unknown'; url: string | null; failedJobs: string[] };
export type CiLog = { jobs: { name: string; stage: string; tail: string }[]; error: string | null };

/** null = no open request, or the host has no pipeline for it. */
export async function refreshPr(env: ProjectEnv, context: UsageContext): Promise<PipelineView | null> {
  const project = connected(env.project);

  if (!project.prId) {
    return null;
  }

  const { client, source } = await authedRemote(env, context, 'read');

  const pr = await client.getPullRequest(project.repoPath, project.prId).catch((e) => {
    throw hostFailure(e, source);
  });

  if (!pr) {
    return null;
  }

  await updateProjectGit(env.db, project.id, { prState: pr.state });

  if (pr.state !== 'open') {
    return null;
  }

  try {
    const pipeline = await client.getPipelineStatus(project.repoPath, project.prId);

    return pipeline && { state: pipeline.state, url: pipeline.url, failedJobs: pipeline.failedJobs.map((j) => j.name) };
  } catch (e) {
    // The request state is already saved: an answer of an unexpected shape must not fail the refresh either.
    console.error(`[git] pipeline read failed ${e instanceof GitHostError ? e.code : 'error'}`);

    return { state: 'unknown', url: null, failedJobs: [] };
  }
}

export async function ciLog(env: ProjectEnv, context: UsageContext): Promise<CiLog> {
  const project = connected(env.project);
  const { prId } = project;

  if (!prId || project.prState !== 'open') {
    throw new RepoFlowError(409, 'no-pr', 'No open merge request');
  }

  const { client, source } = await authedRemote(env, context, 'read');

  try {
    const pipeline = await client.getPipelineStatus(project.repoPath, prId);

    if (pipeline?.state !== 'failed') {
      throw new RepoFlowError(409, 'ci-not-failed', 'The newest pipeline did not fail');
    }

    const jobs = await Promise.all(
      pipeline.failedJobs.slice(0, 3).map(async ({ id, name, stage }) => {
        const log = await client.getJobLog(project.repoPath, id, 200);

        return { name, stage, tail: (log ?? '').slice(-16_000) };
      }),
    );

    // E.g. a child pipeline failed: there would be nothing to hand to the agent.
    if (!jobs.length && !pipeline.error) {
      throw new RepoFlowError(409, 'ci-no-log', 'The failed pipeline has no job log to read');
    }

    return { jobs, error: pipeline.error };
  } catch (e) {
    throw hostFailure(e, source);
  }
}
