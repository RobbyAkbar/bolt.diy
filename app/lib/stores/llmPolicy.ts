import { useStore } from '@nanostores/react';
import { atom } from 'nanostores';
import { useEffect } from 'react';
import { loadSession } from './session';
import type { ProviderInfo } from '~/types/model';

export type ModelRef = { provider: string; model: string };

/** Response of GET /api/llm/policy. */
export type ClientLlmPolicy = {
  mode: 'org' | 'byok';
  noEgress: boolean;
  webTools: boolean;
  starters: boolean;
  selectable: boolean;
  defaults: Partial<Record<'agent' | 'chat' | 'utility' | 'review', ModelRef>>;
  models: Array<ModelRef & { label: string | null; tier: 'A' | 'B' | 'C'; contextWindow: number | null }>;
};

/** null = no company policy known: every component behaves as without this feature. */
export const llmPolicyStore = atom<ClientLlmPolicy | null>(null);

let pending: Promise<ClientLlmPolicy | null> | undefined;

async function fetchPolicy(): Promise<ClientLlmPolicy | null> {
  if (!(await loadSession())?.userId) {
    return null;
  }

  try {
    const res = await fetch('/api/llm/policy', { signal: AbortSignal.timeout(8000) });
    const body = res.ok ? ((await res.json()) as ClientLlmPolicy | null) : null;

    if (!body || (body.mode !== 'org' && body.mode !== 'byok') || !Array.isArray(body.models)) {
      return null;
    }

    llmPolicyStore.set(body);

    return body;
  } catch {
    return null;
  }
}

/** Memoised on success only; a failed load leaves the store untouched and the next call retries. */
export function loadLlmPolicy(): Promise<ClientLlmPolicy | null> {
  pending ??= fetchPolicy().then((policy) => {
    if (!policy) {
      pending = undefined;
    }

    return policy;
  });

  return pending;
}

export function useLlmPolicy(): ClientLlmPolicy | null {
  useEffect(() => {
    void loadLlmPolicy();
  }, []);

  return useStore(llmPolicyStore);
}

export function orgProviderList(p: ClientLlmPolicy | null, all: ProviderInfo[]): ProviderInfo[] | null {
  return p?.mode === 'org' ? all.filter((provider) => p.models.some((m) => m.provider === provider.name)) : null;
}

export function defaultSelection(p: ClientLlmPolicy | null, current: ModelRef): ModelRef | null {
  if (p?.mode !== 'org' || p.models.some((m) => m.provider === current.provider && m.model === current.model)) {
    return null;
  }

  return p.defaults.agent ?? null;
}

export function modelControls(p: ClientLlmPolicy | null): { selector: boolean; apiKeys: boolean } {
  return { selector: p?.selectable !== false, apiKeys: p?.mode !== 'org' };
}

/** Step 1 is the provider step; org mode skips it in both directions. */
export function nextOnboardingStep(step: number, dir: 1 | -1, skipProvider: boolean): number {
  const next = step + dir;

  return skipProvider && next === 1 ? next + dir : next;
}
