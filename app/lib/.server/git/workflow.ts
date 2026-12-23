import { resolveGitAuth } from './auth';
import { hostClient } from './hosts';
import { getGitHost } from './store';
import { isBaseBranch, WORK_BRANCH } from './validate';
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
    readonly status: 400 | 403 | 409 | 503,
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

async function remoteOf(env: ProjectEnv, context: UsageContext): Promise<Remote> {
  const project = connected(env.project);
  const host = await getGitHost(env.db, project.gitHostId, await loadMasterKey(context));

  if (!host) {
    throw new RepoFlowError(409, 'no-host', 'Git host not found');
  }

  const auth = await resolveGitAuth(env, context, host, 'read');

  if (!auth) {
    throw new RepoFlowError(503, 'no-token', 'No usable token for the git host');
  }

  const client = hostClient(host, auth.token);

  return { url: client.cloneUrl(project.repoPath), authHeader: client.authHeader() };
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

async function savePoint(env: ProjectEnv, context: UsageContext, message: string) {
  // Nothing to commit answers { committed: false }: success.
  await git(env, context, { op: 'commit', message, author: gitAuthor(env.user) });
}

export async function startCycle(env: ProjectEnv, context: UsageContext): Promise<void> {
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

  await savePoint(env, context, 'Titik simpan sebelum siklus baru');
  await git(env, context, { op: 'fetch', remote, base: project.baseBranch });
  await git(env, context, { op: 'branch', name, base: project.baseBranch });
  await updateProjectGit(env.db, project.id, { workBranch: name, cycle, prId: null, prUrl: null, prState: null });
}

export async function cloneRepo(env: ProjectEnv, context: UsageContext): Promise<void> {
  const project = connected(env.project);
  const remote = await remoteOf(env, context);

  await git(env, context, { op: 'clone', remote, base: project.baseBranch });
  await startCycle(env, context);
}

export async function syncBase(
  env: ProjectEnv,
  context: UsageContext,
  onConflict: 'keep' | 'abort',
): Promise<{ merged: boolean; conflicts: string[] }> {
  const project = connected(env.project);
  const remote = await remoteOf(env, context);

  await savePoint(env, context, 'Titik simpan sebelum memperbarui dari induk');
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
