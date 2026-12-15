import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { z } from 'zod';
import { readJson } from '~/lib/.server/history/http';
import { audit } from '~/lib/.server/org/audit';
import { toView, withProject } from '~/lib/.server/projects/access';
import { updateProject } from '~/lib/.server/projects/store';

const patchBody = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().max(500).optional(),
  archived: z.boolean().optional(),
});

export const loader = (args: LoaderFunctionArgs) =>
  withProject(args, { need: 'read', methods: ['GET'] }, async ({ db, project, role }) =>
    Response.json(await toView(db, project, role, Date.now())),
  );

export const action = (args: ActionFunctionArgs) =>
  withProject(args, { need: 'manage', methods: ['PATCH', 'DELETE'] }, async (env) => {
    const isDelete = args.request.method === 'DELETE';

    const body = isDelete
      ? { success: true as const, data: { archived: true } }
      : patchBody.safeParse(await readJson<unknown>(args.request));

    if (!body.success) {
      return Response.json({ error: 'invalid body' }, { status: 400 });
    }

    const { project, db } = env;
    const updated = (await updateProject(db, project.id, body.data))!;

    if (body.data.archived !== undefined && body.data.archived !== !!project.archivedAt) {
      await audit(env, args.request, {
        action: 'project.archived',
        targetType: 'project',
        targetId: project.id,
        projectId: project.id,
        detail: { archived: body.data.archived },
      });
    }

    return isDelete ? Response.json({ ok: true }) : Response.json(await toView(db, updated, env.role, Date.now()));
  });
