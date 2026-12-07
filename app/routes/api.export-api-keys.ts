import type { LoaderFunction } from 'react-router';
import { getRequestCredentials } from '~/lib/.server/settings/credentials';
import { getApiKeysFromCookie } from '~/lib/api/cookies';

export const loader: LoaderFunction = async ({ request, context }) => {
  /*
   * Export only keys supplied by this browser session. Server environment keys
   * belong to the deployment owner and must never be exposed to anonymous users.
   * With keys on the account they are never exported; without a master key they stay in the cookie.
   */
  const { keysOnAccount } = await getRequestCredentials(request, context);
  const keys = keysOnAccount ? {} : getApiKeysFromCookie(request.headers.get('Cookie'));

  return Response.json(keys, {
    headers: { 'Cache-Control': 'no-store' },
  });
};
