import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { z } from 'zod';
import { createGitHost, listGitHosts } from '~/lib/.server/git/store';
import { baseUrlSchema } from '~/lib/.server/git/validate';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { normalizeSecretValue } from '~/lib/.server/settings/store';
import type { UsageContext } from '~/lib/.server/usage/identity';

const schema = z
  .object({
    kind: z.literal('gitlab'),
    name: z.string().trim().min(1).max(100),
    baseUrl: baseUrlSchema,
    allowUserTokens: z.boolean(),
    defaultNamespace: z.string().trim().min(1).max(200).nullable().optional(),
    token: z.string(),
  })
  .strict();

const fail = (error: string, status = 400) => Response.json({ error }, { status });

export async function loader(args: LoaderFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['GET'] }, async (env) => {
    const mk = await loadMasterKey(args.context as UsageContext);

    return Response.json({ hosts: await listGitHosts(env.db, mk) });
  });
}

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['POST'] }, async (env) => {
    const parsed = schema.safeParse(await args.request.json().catch(() => null));
    const token = parsed.success ? normalizeSecretValue(parsed.data.token) : null;

    if (!parsed.success || !token) {
      return fail('Invalid Git host');
    }

    const mk = await loadMasterKey(args.context as UsageContext);

    if (!mk) {
      return fail('Company keys are disabled: SECRETS_ENCRYPTION_KEY is not set', 503);
    }

    const host = await createGitHost(env.db, mk, {
      ...parsed.data,
      defaultNamespace: parsed.data.defaultNamespace ?? null,
      token,
    });

    await audit(env, args.request, {
      action: 'git_host.created',
      targetType: 'git_host',
      targetId: host.id,
      detail: { name: host.name, baseUrl: host.baseUrl, tokenChanged: true },
    });

    return Response.json(host, { status: 201 });
  });
}
