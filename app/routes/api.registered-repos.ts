import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { z } from 'zod';
import { resolveGitAuth } from '~/lib/.server/git/auth';
import { hostClient, REPO_PATH } from '~/lib/.server/git/hosts';
import { createRegisteredRepo, listRegisteredRepos } from '~/lib/.server/git/repos';
import { getGitHost } from '~/lib/.server/git/store';
import { isBaseBranch } from '~/lib/.server/git/validate';
import { readJson } from '~/lib/.server/history/http';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import type { UsageContext } from '~/lib/.server/usage/identity';

const body = z
  .object({
    gitHostId: z.string().min(1).max(100),
    repoPath: z.string().regex(REPO_PATH),
    baseBranch: z.string().optional(),
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().max(500).optional(),
    audience: z.enum(['business', 'developer', 'all']).default('developer'),
  })
  .strict();

const fail = (error: string, status = 400) => Response.json({ error }, { status });

export const loader = (args: LoaderFunctionArgs) =>
  withUser(args, { roles: ['admin', 'developer'], methods: ['GET'] }, async (env) =>
    Response.json(await listRegisteredRepos(env.db)),
  );

export const action = (args: ActionFunctionArgs) =>
  withUser(args, { roles: ['admin', 'developer'], methods: ['POST'] }, async (env) => {
    const parsed = body.safeParse(await readJson<unknown>(args.request));

    if (!parsed.success) {
      return fail('Invalid repository');
    }

    const context = args.context as UsageContext;
    const mk = await loadMasterKey(context);

    if (!mk) {
      return fail('Key storage is not configured', 503);
    }

    const host = await getGitHost(env.db, parsed.data.gitHostId, mk);

    if (!host) {
      return fail('Host not found', 404);
    }

    const auth = await resolveGitAuth(env, context, host, 'read');

    if (!auth) {
      return fail('The host has no usable service token', 409);
    }

    let found;

    try {
      found = await hostClient(host, auth.token).getRepo(parsed.data.repoPath);
    } catch {
      return fail('Git host request failed', 502);
    }

    if (!found) {
      return fail('Repository not found or not visible to the service account');
    }

    const baseBranch = parsed.data.baseBranch ?? found.defaultBranch;

    // GitLab names a default branch for a repository that has no commit yet.
    if (found.empty || !baseBranch) {
      return fail('Repository is empty');
    }

    if (!isBaseBranch(baseBranch)) {
      return fail('Invalid base branch');
    }

    const repo = await createRegisteredRepo(
      env.db,
      {
        name: parsed.data.name ?? found.name,
        description: parsed.data.description ?? null,
        gitHostId: host.id,
        repoPath: parsed.data.repoPath,
        baseBranch,
        audience: parsed.data.audience,
      },
      env.userId,
    );

    if (repo === 'duplicate') {
      return fail('Repository is already registered', 409);
    }

    await audit(env, args.request, {
      action: 'repo.registered',
      targetType: 'registered_repo',
      targetId: repo.id,
      detail: { gitHostId: host.id, repoPath: repo.repoPath, baseBranch },
    });

    return Response.json(repo, { status: 201 });
  });
