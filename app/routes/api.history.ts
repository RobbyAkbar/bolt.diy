import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { createChat, listChats } from '~/lib/.server/history/chats';
import { invalidFields, readChatRequest, withHistory } from '~/lib/.server/history/http';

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

    const { urlId, description, metadata, timestamp, importKey } = meta as {
      urlId?: string;
      description?: string;
      metadata?: any;
      timestamp?: string;
      importKey?: string;
    };

    return Response.json(await createChat(env, { messagesGz, urlId, description, metadata, timestamp, importKey }));
  });
}
