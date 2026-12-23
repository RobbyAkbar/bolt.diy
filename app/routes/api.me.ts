import type { LoaderFunctionArgs } from 'react-router';
import { hasGitHost } from '~/lib/.server/git/store';
import { requireUser } from '~/lib/.server/org/auth';
import { getLlmPolicy } from '~/lib/.server/org/model-policy';
import { readEnv, type UsageContext } from '~/lib/.server/usage/identity';
import type { Me } from '~/lib/stores/session';

// The value lands in an href: only a same-origin path or an http(s) URL may through.
const safeLogoutUrl = (value: string | undefined): string | null => {
  const url = value?.trim();

  return url && (/^\/(?![/\\])/.test(url) || /^https?:\/\//i.test(url)) ? url : null;
};

export async function loader({ request, context }: LoaderFunctionArgs) {
  const ctx = context as unknown as UsageContext;
  const env = await requireUser(request, ctx);

  if (env instanceof Response) {
    // 404 = not server mode: the client asks in every edition, so answer 200 there.
    const res = env.status === 404 ? Response.json({ userId: null }) : env;
    res.headers.set('Cache-Control', 'no-store');

    return res;
  }

  const { user } = env;

  const me: Me = {
    userId: user.userId,
    name: user.name,
    email: user.email,
    role: user.role,
    runtimeMode: ['', 'hybrid'].includes(readEnv(ctx, 'RAKIT_RUNTIME_MODE')?.trim().toLowerCase() ?? '')
      ? 'hybrid'
      : 'remote-only',
    features: {
      projects: true,
      orgModels: (await getLlmPolicy(env.db)).mode === 'org',
      companyGit: await hasGitHost(env.db),
    },
    logoutUrl: safeLogoutUrl(readEnv(ctx, 'AUTH_LOGOUT_URL')),
  };

  return Response.json(me, { headers: { 'Cache-Control': 'no-store' } });
}
