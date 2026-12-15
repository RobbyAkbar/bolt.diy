import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { createChat, listChats } from '~/lib/.server/history/chats';
import { invalidFields, readChatRequest, withHistory } from '~/lib/.server/history/http';
import { audit } from '~/lib/.server/org/audit';
import { requireProjectRole } from '~/lib/.server/projects/access';

export const loader = (args: LoaderFunctionArgs) =>
  withHistory(args, async (env) => Response.json(await listChats(env)));

export async function action(args: ActionFunctionArgs) {
  if (args.request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  return withHistory(args, async (env) => {
    const parsed = await readChatRequest(args.request);

    if (parsed instanceof Response) {
      return parsed;
    }

    const { meta, messagesGz } = parsed;

    if (!messagesGz) {
      return Response.json({ error: 'messages required' }, { status: 400 });
    }

    const invalid = invalidFields(meta);

    if (invalid) {
      return invalid;
    }

    const { urlId, description, metadata, timestamp, importKey, projectId } = meta as {
      urlId?: string;
      description?: string;
      metadata?: any;
      timestamp?: string;
      importKey?: string;
      projectId?: string;
    };

    // A thread in an existing project needs a role that may hold its workspace (viewers do not add threads).
    if (projectId !== undefined) {
      const scoped = await requireProjectRole(env, projectId, 'lease');

      if (scoped instanceof Response) {
        return scoped;
      }
    }

    const chat = await createChat(env, { messagesGz, urlId, description, metadata, timestamp, importKey, projectId });

    if (chat.createdProject) {
      await audit(env, args.request, {
        action: 'project.created',
        targetType: 'project',
        targetId: chat.projectId,
        projectId: chat.projectId,
      });
    }

    return Response.json(chat);
  });
}
