import type { ActionFunctionArgs } from 'react-router';
import { internalSecretOk } from '~/lib/.server/api-guard';
import { authorizeApp, authorizeWorkspace } from '~/lib/.server/projects/access';
import { readEnv, type UsageContext } from '~/lib/.server/usage/identity';

const notFound = () => Response.json({ error: 'Not found' }, { status: 404 });
const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);

/** Runtime service -> app: may `subject` open this workspace or deployed app? Secret-guarded; answers 404 to anyone else. */
export async function action({ request, context }: ActionFunctionArgs) {
  const ctx = context as UsageContext;
  const env = (ctx.cloudflare?.env ?? {}) as Record<string, unknown>;
  const db = env.USAGE_DB as D1Database | undefined;

  if (request.method !== 'POST' || !internalSecretOk(request, env) || !db) {
    return notFound();
  }

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return Response.json({ error: 'invalid body' }, { status: 400 });
  }

  const provider = readEnv(ctx, 'AUTH_PROVIDER')?.trim().toLowerCase() || 'basic';

  // Any `app` field makes this a question about a deployed app; an invalid name gets no subject, hence 'none'.
  const grant =
    'app' in body
      ? await authorizeApp(db, provider, str(body.app) && str(body.subject), ctx)
      : await authorizeWorkspace(
          db,
          provider,
          { subject: str(body.subject), sandboxId: str(body.sandboxId), host: str(body.host) },
          Date.now(),
          ctx,
        );

  return Response.json(grant, { headers: { 'Cache-Control': 'no-store' } });
}
