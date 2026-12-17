import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  defaultSelection,
  llmPolicyStore,
  loadLlmPolicy,
  modelControls,
  nextOnboardingStep,
  orgProviderList,
  type ClientLlmPolicy,
} from './llmPolicy';

const org = {
  mode: 'org',
  noEgress: false,
  webTools: true,
  starters: true,
  selectable: true,
  defaults: { agent: { provider: 'OpenAILike', model: 'corp-coder' } },
  models: [{ provider: 'OpenAILike', model: 'corp-coder', label: null, tier: 'B', contextWindow: 32768 }],
} as ClientLlmPolicy;

describe('llmPolicy', () => {
  it('orgProviderList: org → only providers that have an allowed model; byok or null → null', () => {
    expect(orgProviderList(org, [{ name: 'OpenAI' }, { name: 'OpenAILike' }] as any)!.map((p) => p.name)).toEqual([
      'OpenAILike',
    ]);
    expect(orgProviderList({ ...org, mode: 'byok' }, [] as any)).toBeNull();
    expect(orgProviderList(null, [] as any)).toBeNull();
  });

  it('defaultSelection replaces a selection the policy does not allow', () => {
    expect(defaultSelection(org, { provider: 'OpenAI', model: 'gpt-4o' })).toEqual({
      provider: 'OpenAILike',
      model: 'corp-coder',
    });
    expect(defaultSelection(org, { provider: 'OpenAILike', model: 'corp-coder' })).toBeNull();
    expect(defaultSelection({ ...org, mode: 'byok' }, { provider: 'OpenAI', model: 'gpt-4o' })).toBeNull();
  });

  it('defaultSelection compares model ids exactly (slashes, colons, case)', () => {
    const p = {
      ...org,
      models: [{ ...org.models[0], model: 'Org/Coder:7B' }],
      defaults: { agent: { provider: 'OpenAILike', model: 'Org/Coder:7B' } },
    };
    expect(defaultSelection(p, { provider: 'OpenAILike', model: 'Org/Coder:7B' })).toBeNull();
    expect(defaultSelection(p, { provider: 'OpenAILike', model: 'org/coder:7b' })).toEqual({
      provider: 'OpenAILike',
      model: 'Org/Coder:7B',
    });
    expect(defaultSelection(null, { provider: 'OpenAI', model: 'gpt-4o' })).toBeNull();
  });

  it('modelControls: business in org sees neither; developer in org sees only the selector; byok sees both', () => {
    expect(modelControls({ ...org, selectable: false })).toEqual({ selector: false, apiKeys: false });
    expect(modelControls(org)).toEqual({ selector: true, apiKeys: false });
    expect(modelControls(null)).toEqual({ selector: true, apiKeys: true });
  });

  it('nextOnboardingStep skips the provider step in both directions', () => {
    expect([nextOnboardingStep(0, 1, true), nextOnboardingStep(2, -1, true), nextOnboardingStep(0, 1, false)]).toEqual([
      2, 0, 1,
    ]);
  });
});

describe('loadLlmPolicy', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    llmPolicyStore.set(null);
  });

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

  it('leaves the store untouched on a failed policy fetch, then retries on the next call', async () => {
    const me = { userId: 'u1', features: { projects: false, orgModels: true } };

    let policyOk = false;

    const fetchMock = vi.fn(async (url: string) =>
      url === '/api/me' ? json(me) : policyOk ? json(org) : json({ error: 'x' }, 404),
    );
    vi.stubGlobal('fetch', fetchMock);
    llmPolicyStore.set({ ...org, noEgress: true });

    expect(await loadLlmPolicy()).toBeNull();
    expect(llmPolicyStore.get()?.noEgress).toBe(true);

    policyOk = true;
    expect(await loadLlmPolicy()).toEqual(org);
    expect(llmPolicyStore.get()).toEqual(org);

    await loadLlmPolicy();
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/llm/policy')).toHaveLength(2);
  });
});
