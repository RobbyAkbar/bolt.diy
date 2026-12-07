import type { LoaderFunctionArgs } from 'react-router';
import { requireHistoryUser } from '~/lib/.server/history/users';
import type { UsageContext } from '~/lib/.server/usage/identity';

export async function loader({ request, context }: LoaderFunctionArgs) {
  const env = await requireHistoryUser(request, context as unknown as UsageContext);

  if (env instanceof Response) {
    // 404 means server history is not configured: not an error for the client.
    return env.status === 404 ? Response.json({ userId: null }) : env;
  }

  return Response.json({ userId: env.userId });
}
