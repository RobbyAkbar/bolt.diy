// Type-only mirrors of the server results (server types cannot be imported here).
export type Host = {
  id: string;
  name: string;
  kind: 'gitlab';
  baseUrl: string;
  allowUserTokens: boolean;
  hasUserToken: boolean;
  userTokenLast4: string | null;
  userTokenRefused: boolean;
};
export type HostRepo = { path: string; name: string; defaultBranch: string; empty: boolean; webUrl: string };
export type Audience = 'developer' | 'business' | 'all';
export type RegisteredRepo = {
  id: string;
  name: string;
  description: string | null;
  gitHostId: string;
  repoPath: string;
  baseBranch: string;
  audience: Audience;
  status: 'draft' | 'active' | 'hidden';
  onboardedBy: string;
  updatedAt: number;
};

/** Unlike the admin `call`, keeps the status and the `code` of an error answer (409 `not-onboarded`). */
export async function request(method: string, url: string, body?: unknown): Promise<{ ok: boolean; body: any }> {
  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

    const json = (await res.json().catch(() => null)) as any;

    return { ok: res.ok, body: res.ok ? json : { ...json, error: json?.error ?? res.statusText } };
  } catch (error) {
    return { ok: false, body: { error: error instanceof Error ? error.message : 'Network error' } };
  }
}
