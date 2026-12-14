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

  /** True when keys come from the account (server mode with a valid master key); false means cookie behaviour. */
  keysOnAccount: boolean;
};

/* With per-user auth configured, keys and provider settings come from the account; cookies are never trusted. */
export async function getRequestCredentials(request: Request, context: unknown): Promise<RequestCredentials> {
  const ctx = context as UsageContext;
  const cookieHeader = request.headers.get('Cookie');
  const env = await requireHistoryUser(request, ctx);

  if (env instanceof Response) {
    // Only 404 means "not server mode"; 401 and 403 (disabled) get the empty result.
    return env.status === 404
      ? {
          apiKeys: getApiKeysFromCookie(cookieHeader),
          providerSettings: getProviderSettingsFromCookie(cookieHeader),
          serverMode: false,
          keysOnAccount: false,
        }
      : { apiKeys: {}, providerSettings: {}, serverMode: true, keysOnAccount: false };
  }

  const mk = await loadMasterKey(ctx);

  return {
    apiKeys: mk ? await readSecrets(env.db, mk, env.userId) : getApiKeysFromCookie(cookieHeader),
    providerSettings: (await getSettings(env.db, env.userId))?.providers ?? {},
    serverMode: true,
    keysOnAccount: !!mk,
  };
}
