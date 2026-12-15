import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { z } from 'zod';
import { readJson } from '~/lib/.server/history/http';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { listProjectsFor, toView } from '~/lib/.server/projects/access';
import { createProject } from '~/lib/.server/projects/store';

export const createBody = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().max(500).optional(),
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

    const project = await createProject(env.db, { ...body.data, ownerId: env.userId });
    await audit(env, args.request, {
      action: 'project.created',
      targetType: 'project',
      targetId: project.id,
      projectId: project.id,
    });

    return Response.json(await toView(env.db, project, 'owner', Date.now()), { status: 201 });
  });
