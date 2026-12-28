import type { ActionFunctionArgs } from 'react-router';
import { getGitHost, gitSecretName } from '~/lib/.server/git/store';
import { normalizeGitToken } from '~/lib/.server/git/validate';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { deleteSecret, putSecret } from '~/lib/.server/settings/store';
import type { UsageContext } from '~/lib/.server/usage/identity';

const fail = (error: string, status: number) => Response.json({ error }, { status });

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { roles: ['admin', 'developer'], methods: ['PUT', 'DELETE'] }, async (env) => {
    const id = args.params.id ?? '';
    const name = gitSecretName(id);

    if (args.request.method === 'DELETE') {
      await deleteSecret(env.db, env.userId, name);
      await audit(env, args.request, {
        action: 'git_token.removed',
        targetType: 'git_host',
        targetId: id,
        detail: { hostId: id },
      });

      return new Response(null, { status: 204 });
    }

    const mk = await loadMasterKey(args.context as UsageContext);

    if (!mk) {
      return fail('Key storage is not configured', 503);
    }

    const host = await getGitHost(env.db, id, mk);

    if (!host) {
      return fail('Not found', 404);
    }

    if (!host.allowUserTokens) {
      return fail('Personal tokens are not allowed on this host', 403);
    }

    const body = (await args.request.json().catch(() => null)) as { token?: unknown } | null;
    const token = normalizeGitToken(body?.token);

    if (!token) {
      return fail('Invalid token', 400);
    }

    await putSecret(env.db, mk, env.userId, name, token);
    await audit(env, args.request, {
      action: 'git_token.saved',
      targetType: 'git_host',
      targetId: id,
      detail: { hostId: id },
    });

    return new Response(null, { status: 204 });
  });
}
