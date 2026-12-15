import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { z } from 'zod';
import { readJson } from '~/lib/.server/history/http';
import { audit } from '~/lib/.server/org/audit';
import { withProject } from '~/lib/.server/projects/access';
import { listMembers, removeMember, setMember } from '~/lib/.server/projects/store';
import type { UsageContext } from '~/lib/.server/usage/identity';

const putBody = z.object({ role: z.enum(['owner', 'editor', 'reviewer', 'viewer']) });

const fail = (error: string, status: number) => Response.json({ error }, { status });
const NOT_FOUND = () => fail('Not found', 404);
const LAST_OWNER = () => fail('A project needs at least one owner', 409);

export const loader = (args: LoaderFunctionArgs) =>
  withProject(args, { need: 'read', methods: ['GET'] }, async ({ db, project }) => {
    const member = (await listMembers(db, project.id, args.context as UsageContext)).find(
      (m) => m.userId === args.params.userId,
    );

    return member ? Response.json(member) : NOT_FOUND();
  });

export const action = (args: ActionFunctionArgs) =>
  withProject(args, { need: 'manage', methods: ['PUT', 'DELETE'] }, async (env) => {
    const { db, project, user } = env;
    const userId = args.params.userId ?? '';

    const base = {
      action: 'project.member_changed',
      targetType: 'project',
      targetId: project.id,
      projectId: project.id,
    };

    if (args.request.method === 'DELETE') {
      const out = await removeMember(db, project.id, userId);

      if (out !== 'ok') {
        return out === 'last_owner' ? LAST_OWNER() : NOT_FOUND();
      }

      await audit(env, args.request, { ...base, detail: { userId, role: null } });

      return Response.json({ ok: true });
    }

    const body = putBody.safeParse(await readJson<unknown>(args.request));

    if (!body.success) {
      return fail('invalid role', 400);
    }

    const { role } = body.data;
    const admin = args.context as UsageContext;
    const out = await setMember(db, project.id, userId, role, user.userId, admin);

    if (out === 'unknown_user') {
      return NOT_FOUND();
    }

    if (out === 'business_reviewer') {
      return fail('Business users cannot be reviewers', 400);
    }

    if (out === 'last_owner') {
      return LAST_OWNER();
    }

    await audit(env, args.request, { ...base, detail: { userId, role } });

    return Response.json((await listMembers(db, project.id, admin)).find((m) => m.userId === userId));
  });
