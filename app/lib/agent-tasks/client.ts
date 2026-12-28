import { atom } from 'nanostores';
import type { ClientLlmPolicy, ModelRef } from '~/lib/stores/llmPolicy';

export type Tier = 'A' | 'B' | 'C';

export type AgentTaskResult =
  | { sent: true }
  | { sent: false; reason: 'tier-low' | 'busy' | 'unavailable' | 'draft' }
  | { sent: false; reason: 'blocked'; blockKey: string };

/** Set by useAgentTasks while a chat is mounted. */
export const agentTaskRunner = atom<((text: string) => AgentTaskResult) | null>(null);

/** Tier of the model the open chat sends with; null = not known (byok, or no policy loaded): nothing is withheld. */
export const chatTier = atom<Tier | null>(null);

export function tierOf(policy: ClientLlmPolicy | null, selected: ModelRef): Tier | null {
  if (policy?.mode !== 'org') {
    return null;
  }

  return policy.models.find((m) => m.provider === selected.provider && m.model === selected.model)?.tier ?? null;
}

export function tierAllows(tier: Tier | null, min: Tier): boolean {
  // 'A' < 'B' < 'C' as strings, and A is the strongest.
  return tier === null || tier <= min;
}

export function runAgentTask(text: string, min: Tier): AgentTaskResult {
  if (!tierAllows(chatTier.get(), min)) {
    return { sent: false, reason: 'tier-low' };
  }

  return agentTaskRunner.get()?.(text) ?? { sent: false, reason: 'unavailable' };
}
