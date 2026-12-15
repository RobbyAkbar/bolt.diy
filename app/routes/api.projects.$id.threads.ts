import type { LoaderFunctionArgs } from 'react-router';
import { listThreads } from '~/lib/.server/history/chats';
import { withProject } from '~/lib/.server/projects/access';

export const loader = (args: LoaderFunctionArgs) =>
  withProject(args, { need: 'read', methods: ['GET'] }, async (env) =>
    Response.json(await listThreads(env, env.project.id)),
  );
