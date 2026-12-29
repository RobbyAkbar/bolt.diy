// Type-only mirror of the GET /api/admin/llm result (the server types live under app/lib/.server and cannot be imported here).
export type Provider = {
  provider: string;
  enabled: boolean;
  baseUrl: string | null;
  dataLocation: 'local' | 'cloud';
  hasKey: boolean;
  last4: string | null;
  keyUnreadable: boolean;
};
export type Tier = 'A' | 'B' | 'C';
export type Model = {
  provider: string;
  model: string;
  label: string | null;
  tier: Tier;
  contextWindow: number | null;
  enabled: boolean;
};
export type ModelRef = { provider: string; model: string };
export type TaskClass = 'agent' | 'chat' | 'utility' | 'review';
export type Policy = {
  mode: 'org' | 'byok';
  defaults: Partial<Record<TaskClass, ModelRef>>;
  noEgress: boolean;
  webTools: boolean;
};
export type Quota = { scope: 'user' | 'role' | 'global'; scopeId: string; tokenLimit: number };
export type LlmState = {
  policy: Policy;
  providers: Provider[];
  models: Model[];
  quotas: Quota[];
  knownProviders: { name: string; models: string[] }[];
  users: { id: string; name: string | null; email: string | null }[];
  keysEnabled: boolean;
  allowed: ModelRef[];
};

/** Saves go through the page: it shows the server error (or "saved") and reloads the state. */
export type Save = (method: 'PUT' | 'DELETE', url: string, body: unknown) => Promise<boolean>;

export async function call(method: string, url: string, body?: unknown): Promise<{ ok: boolean; body: any }> {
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

export const cell = 'px-3 py-2 border-b border-bolt-elements-borderColor text-left align-top';
export const th = `${cell} font-medium`;
export const card = 'flex flex-col gap-3 rounded-lg border border-bolt-elements-borderColor p-4';
export const tableWrap = 'overflow-x-auto rounded-lg border border-bolt-elements-borderColor';
