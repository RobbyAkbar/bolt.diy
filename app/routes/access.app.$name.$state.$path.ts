import type { LoaderFunctionArgs } from 'react-router';
import { requireUser } from '~/lib/.server/org/auth';
import type { UsageContext } from '~/lib/.server/usage/identity';

const NAME = /^[a-z0-9-]{3,40}$/;
const STATE = /^[0-9a-f]{32}$/;
const PATH = /^[A-Za-z0-9_-]{1,4096}$/;

const noStore = (res: Response) => {
  res.headers.set('Cache-Control', 'no-store');

  return res;
};

// A browser without a session on a deployed app lands here behind single sign-on; the runtime path mints the token.
export async function loader({ request, context, params }: LoaderFunctionArgs) {
  const env = await requireUser(request, context as unknown as UsageContext);

  if (env instanceof Response) {
    return noStore(env);
  }

  const { name = '', state = '', path = '' } = params;

  // The target is rebuilt from checked parts only, so it cannot leave this host or this route.
  if (!NAME.test(name) || !STATE.test(state) || !PATH.test(path)) {
    return noStore(new Response('Not found', { status: 404 }));
  }

  return noStore(
    new Response(null, { status: 302, headers: { Location: `/runtime/app-grant/${name}/${state}/${path}` } }),
  );
}
