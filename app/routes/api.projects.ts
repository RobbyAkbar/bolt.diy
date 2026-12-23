import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { z } from 'zod';
import { getRegisteredRepo } from '~/lib/.server/git/repos';
import { readJson } from '~/lib/.server/history/http';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { listProjectsFor, toView } from '~/lib/.server/projects/access';
import { createProject } from '~/lib/.server/projects/store';

export const createBody = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().max(500).optional(),
  registeredRepoId: z.string().min(1).max(100).optional(),
});

export const loader = (args: LoaderFunctionArgs) =>
  withUser(args, { methods: ['GET'] }, async ({ db, user }) =>
    Response.json(
      await listProjectsFor(db, user, { archived: new URL(args.request.url).searchParams.get('archived') === '1' }),
    ),
  );

export const action = (args: ActionFunctionArgs) =>
  withUser(args, { methods: ['POST'] }, async (env) => {
    const body = createBody.safeParse(await readJson<unknown>(args.request));

    if (!body.success) {
      return Response.json({ error: 'invalid body' }, { status: 400 });
    }

    const { registeredRepoId, ...rest } = body.data;

    let repo;

    if (registeredRepoId !== undefined) {
      if (env.user.role === 'business') {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }

      const found = await getRegisteredRepo(env.db, registeredRepoId);

      if (!found || found.status === 'hidden') {
        return Response.json({ error: 'Repository not available' }, { status: 400 });
      }

      repo = { id: found.id, gitHostId: found.gitHostId, repoPath: found.repoPath, baseBranch: found.baseBranch };
    }

    const project = await createProject(env.db, {
      ...rest,
      ownerId: env.userId,
      ...(repo ? { kind: 'existing' as const, repo } : {}),
    });
    await audit(env, args.request, {
      action: 'project.created',
      targetType: 'project',
      targetId: project.id,
      projectId: project.id,
    });

    return Response.json(await toView(env.db, project, 'owner', Date.now()), { status: 201 });
  });
