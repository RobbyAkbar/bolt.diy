import type { LoaderFunctionArgs } from 'react-router';
import { gitSecretName, listGitHosts } from '~/lib/.server/git/store';
import { withUser } from '~/lib/.server/org/auth';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import type { UsageContext } from '~/lib/.server/usage/identity';

export async function loader(args: LoaderFunctionArgs) {
  return withUser(args, { roles: ['admin', 'developer'], methods: ['GET'] }, async (env) => {
    const mk = await loadMasterKey(args.context as UsageContext);
    const hosts = await listGitHosts(env.db, mk);

    const rows = await env.db
      .prepare("SELECT name, last4, refused_at FROM user_secrets WHERE user_id = ? AND name LIKE 'git.%'")
      .bind(env.userId)
      .all<{ name: string; last4: string | null; refused_at: string | null }>();

    const secrets = Object.fromEntries(rows.results.map((r) => [r.name, r]));

    return Response.json(
      hosts.map((h) => {
        const s = secrets[gitSecretName(h.id)];

        return {
          id: h.id,
          name: h.name,
          kind: h.kind,
          baseUrl: h.baseUrl,
          allowUserTokens: h.allowUserTokens,
          hasUserToken: !!s,
          userTokenLast4: s?.last4 ?? null,

          // The host refused it at the last send that used it.
          userTokenRefused: !!s?.refused_at,
        };
      }),
    );
  });
}
