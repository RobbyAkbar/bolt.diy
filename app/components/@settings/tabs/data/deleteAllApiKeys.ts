import { toast } from 'react-toastify';
import { removeSecureCookie } from '~/lib/api/secure-cookies';
import { removeSecret, secretsStore, serverKeysActive } from '~/lib/stores/userSettings';

/** Deletes every saved key (account keys when signed in, else the cookie); returns true when all were deleted. */
export async function deleteAllApiKeys(): Promise<boolean> {
  removeSecureCookie('apiKeys', { path: '/' });

  if (serverKeysActive()) {
    const names = Object.keys(secretsStore.get());

    let failed = 0;

    for (const name of names) {
      try {
        await removeSecret(name);
      } catch {
        failed++;
      }
    }

    if (failed > 0) {
      toast.error(`Could not delete ${failed} of ${names.length} API keys.`);
      return false;
    }
  }

  toast.success('All saved API keys were deleted');

  return true;
}
