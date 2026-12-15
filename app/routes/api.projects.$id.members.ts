import type { LoaderFunctionArgs } from 'react-router';
import { withProject } from '~/lib/.server/projects/access';
import { listMembers, searchUsers } from '~/lib/.server/projects/store';
import type { UsageContext } from '~/lib/.server/usage/identity';

export const loader = (args: LoaderFunctionArgs) =>
  withProject(args, { need: 'read', methods: ['GET'] }, async ({ db, project, role }) => {
    const admin = args.context as UsageContext;
    const members = await listMembers(db, project.id, admin);
    const q = new URL(args.request.url).searchParams.get('q');

    if (q === null) {
      return Response.json({ members });
    }

    if (role !== 'owner') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    const term = q.trim();

    return Response.json({
      members,
      candidates: term.length >= 2 ? await searchUsers(db, project.id, term, admin) : [],
    });
  });
