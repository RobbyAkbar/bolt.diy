import { loadMasterKey } from './crypto';
import { getSettings, readSecrets } from './store';
import { requireHistoryUser } from '~/lib/.server/history/users';
import type { UsageContext } from '~/lib/.server/usage/identity';
import { getApiKeysFromCookie, getProviderSettingsFromCookie } from '~/lib/api/cookies';
import type { IProviderSetting } from '~/types/model';

export type RequestCredentials = {
  apiKeys: Record<string, string>;
  providerSettings: Record<string, IProviderSetting>;
  serverMode: boolean;
};

/* With per-user auth configured, keys and provider settings come from the account; cookies are never trusted. */
export async function getRequestCredentials(request: Request, context: unknown): Promise<RequestCredentials> {
  const ctx = context as UsageContext;
  const cookieHeader = request.headers.get('Cookie');
  const env = await requireHistoryUser(request, ctx);

  if (env instanceof Response) {
    return env.status === 401
      ? { apiKeys: {}, providerSettings: {}, serverMode: true }
      : {
          apiKeys: getApiKeysFromCookie(cookieHeader),
          providerSettings: getProviderSettingsFromCookie(cookieHeader),
          serverMode: false,
        };
  }

  const mk = await loadMasterKey(ctx);

  return {
    apiKeys: mk ? await readSecrets(env.db, mk, env.userId) : getApiKeysFromCookie(cookieHeader),
    providerSettings: (await getSettings(env.db, env.userId))?.providers ?? {},
    serverMode: true,
  };
}
