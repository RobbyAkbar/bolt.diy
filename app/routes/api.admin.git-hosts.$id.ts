import type { ActionFunctionArgs } from 'react-router';
import { z } from 'zod';
import { hostClient } from '~/lib/.server/git/hosts';
import { GitHostError } from '~/lib/.server/git/hosts/types';
import {
  deleteGitHost,
  deleteUserGitTokens,
  getGitHost,
  readServiceToken,
  updateGitHost,
} from '~/lib/.server/git/store';
import { baseUrlSchema, normalizeGitToken } from '~/lib/.server/git/validate';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import type { UsageContext } from '~/lib/.server/usage/identity';

const putSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    baseUrl: baseUrlSchema,
    allowUserTokens: z.boolean(),
    defaultNamespace: z.string().trim().min(1).max(200).nullable(),
    token: z.string(),
  })
  .partial()
  .strict();

const testSchema = z.object({ action: z.literal('test') }).strict();

const fail = (error: string, status = 400) => Response.json({ error }, { status });

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['PUT', 'DELETE', 'POST'] }, async (env) => {
    const id = args.params.id ?? '';
    const method = args.request.method;

    if (method === 'DELETE') {
      const host = await getGitHost(env.db, id, null);
      const res = await deleteGitHost(env.db, id);

      if (res === 'missing') {
        return fail('Host not found', 404);
      }

      if (res === 'in-use') {
        return fail('Host is in use', 409);
      }

      await audit(env, args.request, {
        action: 'git_host.deleted',
        targetType: 'git_host',
        targetId: id,
        detail: { name: host?.name, baseUrl: host?.baseUrl, tokenChanged: false },
      });

      return new Response(null, { status: 204 });
    }

    const mk = await loadMasterKey(args.context as UsageContext);

    if (!mk) {
      return fail('Company keys are disabled: SECRETS_ENCRYPTION_KEY is not set', 503);
    }

    const current = await getGitHost(env.db, id, mk);

    if (!current) {
      return fail('Host not found', 404);
    }

    const body = await args.request.json().catch(() => null);

    if (method === 'POST') {
      if (!testSchema.safeParse(body).success) {
        return fail('Invalid action');
      }

      const token = await readServiceToken(env.db, mk, id);

      if (!token) {
        return Response.json({ ok: false, code: 'auth' });
      }

      try {
        const namespaces = await hostClient(current, token).listNamespaces();

        return Response.json({ ok: true, namespaces: namespaces.length });
      } catch (error) {
        return Response.json({ ok: false, code: error instanceof GitHostError ? error.code : 'failed' });
      }
    }

    const parsed = putSchema.safeParse(body);

    const token = parsed.success && parsed.data.token !== undefined ? normalizeGitToken(parsed.data.token) : undefined;

    if (!parsed.success || token === null) {
      return fail('Invalid Git host');
    }

    // The stored tokens must not follow the host to a new address.
    const moved = parsed.data.baseUrl !== undefined && parsed.data.baseUrl !== current.baseUrl;

    if (moved && token === undefined) {
      return fail('Changing the base URL requires a new token');
    }

    const host = await updateGitHost(env.db, mk, id, { ...parsed.data, token });
    const userTokensRemoved = moved ? await deleteUserGitTokens(env.db, id) : 0;

    await audit(env, args.request, {
      action: 'git_host.updated',
      targetType: 'git_host',
      targetId: id,
      detail: { name: host?.name, baseUrl: host?.baseUrl, tokenChanged: token !== undefined, userTokensRemoved },
    });

    return Response.json(host);
  });
}
