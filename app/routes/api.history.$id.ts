import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { deleteChat, getChat, getThread, updateChat } from '~/lib/.server/history/chats';
import { invalidFields, notFound, readChatRequest, withHistory } from '~/lib/.server/history/http';
import { adoptProjectName } from '~/lib/.server/projects/store';

export const loader = (args: LoaderFunctionArgs) =>
  withHistory(args, async (env) => {
    const chat = await getChat(env, args.params.id!);

    return chat ? Response.json(chat) : notFound();
  });

export const action = (args: ActionFunctionArgs) =>
  withHistory(args, async (env) => {
    const { request } = args;

    // Copy and fork are gone with shared projects.
    if (request.method !== 'PUT' && request.method !== 'DELETE') {
      return new Response('Method not allowed', { status: 405 });
    }

    // Writes take the real id; a urlId (unique only per author) is accepted for the caller's own thread.
    const thread = await getThread(env, args.params.id!);

    if (!thread || (thread.chat.id !== args.params.id && thread.chat.authorId !== env.userId)) {
      return notFound();
    }

    const { chat, project, role } = thread;

    if (request.method === 'DELETE') {
      if (chat.authorId !== env.userId && role !== 'owner') {
        return Response.json({ error: 'Forbidden' }, { status: 403 });
      }

      await deleteChat(env, thread);

      return Response.json({ ok: true });
    }

    if (chat.authorId !== env.userId) {
      return Response.json({ error: 'Only the author can change this thread' }, { status: 403 });
    }

    const parsed = await readChatRequest(request);

    if (parsed instanceof Response) {
      return parsed;
    }

    const { meta: body, messagesGz } = parsed;

    if (typeof body.baseRevision !== 'number') {
      return Response.json({ error: 'baseRevision required' }, { status: 400 });
    }

    const invalid = invalidFields(body);

    if (invalid) {
      return invalid;
    }

    const { description, metadata, baseRevision } = body as any;
    const result = await updateChat(env, chat.id, { messagesGz, description, metadata, baseRevision });

    if (result && description?.trim()) {
      await adoptProjectName(env.db, project.id, description.trim());
    }

    return result ? Response.json(result) : notFound();
  });
