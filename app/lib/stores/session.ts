import { useStore } from '@nanostores/react';
import { atom } from 'nanostores';

export type Me = {
  userId: string;
  name: string;
  email: string | null;
  role: 'admin' | 'developer' | 'business';
  runtimeMode: 'remote-only' | 'hybrid';
  features: { projects: boolean; orgModels: boolean; companyGit: boolean };
  logoutUrl: string | null;
};

export const sessionStore = atom<{ status: 'loading' | 'ready'; me: Me | null }>({ status: 'loading', me: null });

/** The last load failed twice (network, non-OK or non-JSON): the session is unknown, which is not the same as "no session". */
export const sessionLoadFailed = atom<boolean>(false);

let pending: Promise<Me | null> | undefined;

/** One attempt. `undefined` = failed; `null` = a valid "no session" answer (200 { userId: null }). */
async function attempt(): Promise<Me | null | undefined> {
  try {
    const res = await fetch('/api/me', { signal: AbortSignal.timeout(8000) });

    if (!res.ok) {
      return undefined;
    }

    const body = (await res.json()) as Partial<Me> | null;

    // An object without a `userId` key (an error page, `{ error }`) is not an answer.
    if (!body || typeof body !== 'object' || !('userId' in body)) {
      return undefined;
    }

    return body.userId ? (body as Me) : null;
  } catch {
    return undefined;
  }
}

/**
 * Fetches /api/me once per page load (a failed load retries once and is not memoised). Never rejects:
 * a failed load resolves null and sets `sessionLoadFailed`.
 */
export function loadSession(): Promise<Me | null> {
  pending ??= (async () => {
    let result = await attempt();

    if (result === undefined) {
      result = await attempt();
    }

    const me = result ?? null;

    sessionLoadFailed.set(result === undefined);
    sessionStore.set({ status: 'ready', me });

    if (result === undefined) {
      pending = undefined;
    }

    return me;
  })();

  return pending;
}

export function useSession() {
  return useStore(sessionStore);
}

/** A company Git host exists: the browser-token Git features (clone, import, GitHub/GitLab deploy) are hidden. */
export const useCompanyGit = () => useSession().me?.features.companyGit === true;
