import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { getBlob, putBlob, type BlobKind } from '~/lib/.server/history/blobs';
import { getChat, readMessages } from '~/lib/.server/history/chats';
import { notFound, readBody, withHistory } from '~/lib/.server/history/http';

const MAX_BYTES: Record<BlobKind, number> = { snapshot: 160 * 1024 * 1024, git: 55 * 1024 * 1024 };

const isKind = (kind: string | undefined): kind is BlobKind => kind === 'snapshot' || kind === 'git';

export const loader = (args: LoaderFunctionArgs) =>
  withHistory(args, async (env) => {
    const { id, kind } = args.params;

    if (kind === 'messages') {
      const res = await readMessages(env, id!);

      return res
        ? new Response(res.body, {
            headers: {
              'Content-Type': 'application/gzip',
              'Cache-Control': 'private, no-store',
              'X-Revision': String(res.revision),
            },
          })
        : notFound();
    }

    const chat = isKind(kind) ? await getChat(env, id!) : null;
    const blob = chat && (await getBlob(env, chat.id, kind as BlobKind));

    return blob
      ? new Response(await blob.arrayBuffer(), {
          headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store' },
        })
      : notFound();
  });

export const action = (args: ActionFunctionArgs) =>
  withHistory(args, async (env) => {
    const { id, kind } = args.params;

    if (args.request.method !== 'PUT' || kind === 'messages') {
      return new Response('Method not allowed', { status: 405 });
    }

    const chat = isKind(kind) ? await getChat(env, id!) : null;

    if (!chat) {
      return notFound();
    }

    const body = await readBody(args.request, MAX_BYTES[kind as BlobKind]);
    await putBlob(env, chat.id, kind as BlobKind, body);

    return Response.json({ ok: true });
  });
