import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { getBlob, putBlob, type BlobKind } from '~/lib/.server/history/blobs';
import { getChat } from '~/lib/.server/history/chats';
import { notFound, withHistory } from '~/lib/.server/history/http';

const isKind = (kind: string | undefined): kind is BlobKind => kind === 'snapshot' || kind === 'git';

export const loader = (args: LoaderFunctionArgs) =>
  withHistory(args, async (env) => {
    const { id, kind } = args.params;
    const chat = isKind(kind) ? await getChat(env, id!) : null;
    const blob = chat && (await getBlob(env, chat.id, kind as BlobKind));

    return blob
      ? new Response(await blob.arrayBuffer(), { headers: { 'Content-Type': 'application/octet-stream' } })
      : notFound();
  });

export const action = (args: ActionFunctionArgs) =>
  withHistory(args, async (env) => {
    const { id, kind } = args.params;

    if (args.request.method !== 'PUT') {
      return new Response('Method not allowed', { status: 405 });
    }

    const chat = isKind(kind) ? await getChat(env, id!) : null;

    if (!chat) {
      return notFound();
    }

    await putBlob(env, chat.id, kind as BlobKind, await args.request.arrayBuffer());

    return Response.json({ ok: true });
  });
