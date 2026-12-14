import { useStore } from '@nanostores/react';
import { atom } from 'nanostores';

export type Me = {
  userId: string;
  name: string;
  email: string | null;
  role: 'admin' | 'developer' | 'business';
  runtimeMode: 'remote-only' | 'hybrid';
  features: { projects: boolean; orgModels: boolean };
  logoutUrl: string | null;
};

export const sessionStore = atom<{ status: 'loading' | 'ready'; me: Me | null }>({ status: 'loading', me: null });

let pending: Promise<Me | null> | undefined;

/** Fetches /api/me once per page load. Never rejects: any failure means "no session". */
export function loadSession(): Promise<Me | null> {
  pending ??= (async () => {
    let me: Me | null = null;

    try {
      const res = await fetch('/api/me');
      const body = res.ok ? ((await res.json()) as Partial<Me>) : null;
      me = body?.userId ? (body as Me) : null;
    } catch {
      // me stays null
    }

    sessionStore.set({ status: 'ready', me });

    return me;
  })();

  return pending;
}

export function useSession() {
  return useStore(sessionStore);
}
