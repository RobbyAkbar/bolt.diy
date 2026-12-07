import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { createChat, listChats } from '~/lib/.server/history/chats';
import { readJson, withHistory } from '~/lib/.server/history/http';

export const loader = (args: LoaderFunctionArgs) =>
  withHistory(args, async (env) => Response.json(await listChats(env)));

export async function action(args: ActionFunctionArgs) {
  if (args.request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  return withHistory(args, async (env) => {
    const body = await readJson<Parameters<typeof createChat>[1]>(args.request);

    if (!body || !Array.isArray(body.messages)) {
      return Response.json({ error: 'messages required' }, { status: 400 });
    }

    const { messages, urlId, description, metadata, timestamp, importKey } = body;

    return Response.json(await createChat(env, { messages, urlId, description, metadata, timestamp, importKey }));
  });
}
