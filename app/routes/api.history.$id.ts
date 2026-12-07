import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { gzipText } from '~/lib/.server/history/blobs';
import { copyChat, deleteChat, getChat, updateChat } from '~/lib/.server/history/chats';
import { invalidFields, isPlainObject, notFound, readJson, withHistory } from '~/lib/.server/history/http';

export const loader = (args: LoaderFunctionArgs) =>
  withHistory(args, async (env) => {
    const chat = await getChat(env, args.params.id!);

    return chat ? Response.json(chat) : notFound();
  });

export const action = (args: ActionFunctionArgs) =>
  withHistory(args, async (env) => {
    const { request } = args;

    // Writes take the real id; a urlId is accepted and resolved first.
    const chat = await getChat(env, args.params.id!);

    if (!chat) {
      return notFound();
    }

    if (request.method === 'DELETE') {
      await deleteChat(env, chat.id);
      return Response.json({ ok: true });
    }

    const body = await readJson<unknown>(request);

    if (!isPlainObject(body)) {
      return Response.json({ error: 'invalid body' }, { status: 400 });
    }

    if (request.method === 'PUT') {
      if (typeof body.baseRevision !== 'number') {
        return Response.json({ error: 'baseRevision required' }, { status: 400 });
      }

      const invalid = invalidFields(body);

      if (invalid) {
        return invalid;
      }

      const { messages, description, metadata, baseRevision } = body;
      const messagesGz = Array.isArray(messages) ? await gzipText(JSON.stringify(messages)) : undefined;
      const result = await updateChat(env, chat.id, { messagesGz, description, metadata, baseRevision });

      return result ? Response.json(result) : notFound();
    }

    if (request.method === 'POST') {
      if (!isPlainObject(body.copy) || typeof body.copy.description !== 'string') {
        return Response.json({ error: 'copy.description required' }, { status: 400 });
      }

      const invalid = invalidFields(body.copy);

      if (invalid) {
        return invalid;
      }

      const { description, messages, metadata } = body.copy;
      const messagesGz = Array.isArray(messages) ? await gzipText(JSON.stringify(messages)) : undefined;
      const copy = await copyChat(env, chat.id, { description, messagesGz, metadata });

      return copy ? Response.json(copy) : notFound();
    }

    return new Response('Method not allowed', { status: 405 });
  });
