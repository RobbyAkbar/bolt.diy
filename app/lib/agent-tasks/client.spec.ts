import { beforeEach, describe, expect, it, vi } from 'vitest';
import { agentTaskRunner, chatTier, runAgentTask, tierAllows, tierOf } from './client';
import type { ClientLlmPolicy } from '~/lib/stores/llmPolicy';

const selected = { provider: 'OpenAILike', model: 'm1' };

function policy(mode: 'org' | 'byok', models: ClientLlmPolicy['models']): ClientLlmPolicy {
  return { mode, noEgress: false, webTools: true, starters: true, selectable: true, defaults: {}, models };
}

const listed = [{ ...selected, label: null, tier: 'B' as const, contextWindow: null }];

describe('agent task client', () => {
  beforeEach(() => {
    agentTaskRunner.set(null);
    chatTier.set(null);
  });

  it('tierAllows: unknown tier withholds nothing, otherwise A ≥ B ≥ C', () => {
    expect(tierAllows(null, 'A')).toBe(true);
    expect(tierAllows('B', 'A')).toBe(false);
    expect(tierAllows('A', 'B')).toBe(true);
    expect(tierAllows('C', 'B')).toBe(false);
  });

  it('tierOf: only an org policy that lists the model knows its tier', () => {
    expect(tierOf(null, selected)).toBeNull();
    expect(tierOf(policy('byok', listed), selected)).toBeNull();
    expect(tierOf(policy('org', listed), selected)).toBe('B');
    expect(tierOf(policy('org', listed), { ...selected, model: 'other' })).toBeNull();
    expect(tierOf(policy('org', listed), { ...selected, provider: 'other' })).toBeNull();
  });

  it('refuses a model below the minimum tier without calling the runner', () => {
    const runner = vi.fn(() => ({ sent: true as const }));
    agentTaskRunner.set(runner);
    chatTier.set('C');

    expect(runAgentTask('x', 'B')).toEqual({ sent: false, reason: 'tier-low' });
    expect(runner).not.toHaveBeenCalled();
  });

  it('is unavailable without a runner', () => {
    expect(runAgentTask('x', 'B')).toEqual({ sent: false, reason: 'unavailable' });
  });

  it('passes the runner result through', () => {
    const runner = vi.fn(() => ({ sent: false as const, reason: 'blocked' as const, blockKey: 'k' }));
    agentTaskRunner.set(runner);

    expect(runAgentTask('x', 'A')).toEqual({ sent: false, reason: 'blocked', blockKey: 'k' });
    expect(runner).toHaveBeenCalledWith('x');
  });
});
