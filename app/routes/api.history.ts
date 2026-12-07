import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { createChat, listChats } from '~/lib/.server/history/chats';
import { invalidFields, isPlainObject, readJson, withHistory } from '~/lib/.server/history/http';

export const loader = (args: LoaderFunctionArgs) =>
  withHistory(args, async (env) => Response.json(await listChats(env)));

export async function action(args: ActionFunctionArgs) {
  if (args.request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405 });
  }

  return withHistory(args, async (env) => {
    const body = await readJson<unknown>(args.request);

    if (!isPlainObject(body) || !Array.isArray(body.messages)) {
      return Response.json({ error: 'messages required' }, { status: 400 });
    }

    const invalid = invalidFields(body);

    if (invalid) {
      return invalid;
    }

    const { messages, urlId, description, metadata, timestamp, importKey } = body as Parameters<typeof createChat>[1];

    return Response.json(await createChat(env, { messages, urlId, description, metadata, timestamp, importKey }));
  });
}
