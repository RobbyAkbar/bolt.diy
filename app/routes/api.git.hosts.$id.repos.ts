import type { LoaderFunctionArgs } from 'react-router';
import { resolveGitAuth } from '~/lib/.server/git/auth';
import { hostClient } from '~/lib/.server/git/hosts';
import { GitHostError } from '~/lib/.server/git/hosts/types';
import { getGitHost } from '~/lib/.server/git/store';
import { withUser } from '~/lib/.server/org/auth';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import type { UsageContext } from '~/lib/.server/usage/identity';

const fail = (error: string, status: number) => Response.json({ error }, { status });

export async function loader(args: LoaderFunctionArgs) {
  return withUser(args, { roles: ['admin', 'developer'], methods: ['GET'] }, async (env) => {
    const context = args.context as UsageContext;
    const mk = await loadMasterKey(context);

    if (!mk) {
      return fail('Key storage is not configured', 503);
    }

    const host = await getGitHost(env.db, args.params.id ?? '', mk);

    if (!host) {
      return fail('Not found', 404);
    }

    const auth = await resolveGitAuth(env, context, host, 'read');

    if (!auth) {
      return fail('The host has no usable service token', 409);
    }

    try {
      return Response.json(
        await hostClient(host, auth.token).listRepos(new URL(args.request.url).searchParams.get('q') ?? ''),
      );
    } catch (error) {
      return fail('Git host request failed', error instanceof GitHostError && error.code === 'auth' ? 409 : 502);
    }
  });
}
