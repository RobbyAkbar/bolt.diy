import type { LoaderFunctionArgs } from 'react-router';
import { withUser } from '~/lib/.server/org/auth';
import { describeEgress, parseEgress, type EgressEnv } from '~/lib/.server/org/egress';
import { readEnv, type UsageContext } from '~/lib/.server/usage/identity';

const SOURCE = '/etc/rakit/egress.env';

/** Read-only: shows the configuration the host enforces (compose passes /etc/rakit/egress.env to the app). */
export async function loader(args: LoaderFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['GET'] }, async () => {
    const context = args.context as unknown as UsageContext;

    const env: EgressEnv = {
      RAKIT_EGRESS_ALLOW: readEnv(context, 'RAKIT_EGRESS_ALLOW'),
      RAKIT_EGRESS_DNS: readEnv(context, 'RAKIT_EGRESS_DNS'),
      RAKIT_EGRESS_INTERNET: readEnv(context, 'RAKIT_EGRESS_INTERNET'),
    };

    const parsed = parseEgress(env);

    return 'error' in parsed
      ? Response.json({ source: SOURCE, config: null, rules: [], error: parsed.error })
      : Response.json({ source: SOURCE, config: parsed.config, rules: describeEgress(parsed.config), error: null });
  });
}
