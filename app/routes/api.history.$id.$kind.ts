import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { getBlob, putBlob, type BlobKind } from '~/lib/.server/history/blobs';
import { getThread, readMessages } from '~/lib/.server/history/chats';
import { notFound, readBody, withHistory } from '~/lib/.server/history/http';
import { requireWorkspaceLease } from '~/lib/.server/projects/access';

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

    const thread = isKind(kind) ? await getThread(env, id!) : null;
    const blob = thread && (await getBlob(env, thread.project.blobPrefix, kind as BlobKind));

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

    const thread = isKind(kind) ? await getThread(env, id!) : null;

    if (!thread) {
      return notFound();
    }

    // The project's snapshot/git archive is the shared workspace: only its lease holder writes it.
    const denied = await requireWorkspaceLease({ ...env, project: thread.project, role: thread.role });

    if (denied) {
      return denied;
    }

    const body = await readBody(args.request, MAX_BYTES[kind as BlobKind]);
    await putBlob(env, thread.project.blobPrefix, kind as BlobKind, body);

    return Response.json({ ok: true });
  });
