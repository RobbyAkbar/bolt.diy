import { PayloadTooLargeError } from './chats';
import { requireHistoryUser, type HistoryEnv } from './users';
import type { UsageContext } from '~/lib/.server/usage/identity';

export const notFound = () => Response.json({ error: 'Not found' }, { status: 404 });

/* Auth + uniform error mapping for the history routes. */
export async function withHistory(
  args: { request: Request; context: unknown },
  handler: (env: HistoryEnv) => Promise<Response>,
): Promise<Response> {
  const env = await requireHistoryUser(args.request, args.context as UsageContext);

  if (env instanceof Response) {
    return env;
  }

  try {
    return await handler(env);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return Response.json({ error: 'Chat too large to save to server.' }, { status: 413 });
    }

    // Concurrent create lost the check-then-insert race on a unique index.
    if (error instanceof Error && /unique/i.test(error.message)) {
      return Response.json({ error: 'conflict, retry' }, { status: 409 });
    }

    throw error;
  }
}

export async function readJson<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}
