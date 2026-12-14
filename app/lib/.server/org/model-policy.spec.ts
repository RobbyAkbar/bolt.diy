import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LLM_POLICY,
  getLlmPolicy,
  POLICY_MESSAGES,
  resolveModel,
  toModelInfo,
  validatePolicy,
  type PolicySnapshot,
} from './model-policy';
import { setOrgSetting } from './settings';
import { createTestD1 } from '~/lib/.server/usage/test-d1';
import { LLMManager } from '~/lib/modules/llm/manager';

const prov = (provider: string, enabled: boolean, dataLocation: 'local' | 'cloud', baseUrl: string | null = null) => ({
  provider,
  enabled,
  baseUrl,
  dataLocation,
  hasKey: false,
  last4: null,
  keyUnreadable: false,
  updatedAt: '',
});
const mdl = (provider: string, model: string, tier: 'A' | 'B' | 'C', contextWindow: number | null, enabled = true) => ({
  provider,
  model,
  label: null,
  tier,
  contextWindow,
  enabled,
});

const coder = { provider: 'OpenAILike', model: 'corp-coder' };

const snap: PolicySnapshot = {
  policy: {
    mode: 'org',
    noEgress: false,
    webTools: true,
    defaults: { agent: coder, chat: coder, review: coder, utility: { provider: 'OpenAILike', model: 'corp-small' } },
  },
  providers: [
    prov('OpenAILike', true, 'local', 'http://llm.internal:8000/v1'),
    prov('Anthropic', true, 'cloud'),
    prov('Groq', false, 'cloud'),
  ],
  models: [
    mdl('OpenAILike', 'corp-coder', 'B', 32768),
    mdl('OpenAILike', 'corp-small', 'C', 8192),
    mdl('Anthropic', 'claude-test', 'A', 200000),
    mdl('Anthropic', 'off-model', 'A', null, false),
    mdl('Groq', 'llama', 'C', null),
  ],
};

const dev = { role: 'developer' as const },
  biz = { role: 'business' as const };
const thrown = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e as any;
  }
  throw new Error('did not throw');
};

describe('model-policy', () => {
  it('developer gets an allowed requested model with its tier and context window', () => {
    expect(
      resolveModel(snap, { user: dev, requested: { provider: 'Anthropic', model: 'claude-test' }, taskClass: 'agent' }),
    ).toMatchObject({ provider: 'Anthropic', model: 'claude-test', tier: 'A', contextWindow: 200000 });
  });

  it.each([
    ['OpenAI', 'gpt-4o'],
    ['Anthropic', 'off-model'],
    ['Groq', 'llama'],
    ['OpenAILike', 'Corp-Coder'],
  ])('developer asking for %s/%s -> 400 model_not_allowed', (provider, model) => {
    const err = thrown(() => resolveModel(snap, { user: dev, requested: { provider, model }, taskClass: 'agent' }));
    expect(err).toMatchObject({ status: 400, code: 'model_not_allowed', isRetryable: false });
    expect(err.message).toContain(model);
  });

  it('business always gets the class default, whatever was requested', () => {
    expect(
      resolveModel(snap, {
        user: biz,
        requested: { provider: 'Anthropic', model: 'claude-test' },
        taskClass: 'utility',
      }).model,
    ).toBe('corp-small');
  });

  it('no request -> class default', () => {
    expect(resolveModel(snap, { user: dev, requested: null, taskClass: 'chat' }).model).toBe('corp-coder');
  });

  it('a default that is no longer allowed -> 503 llm_policy_incomplete naming the class', () => {
    const s = {
      ...snap,
      policy: {
        ...snap.policy,
        defaults: { ...snap.policy.defaults, review: { provider: 'Anthropic', model: 'off-model' } },
      },
    };

    const err = thrown(() => resolveModel(s, { user: dev, requested: null, taskClass: 'review' }));
    expect(err).toMatchObject({ status: 503, code: 'llm_policy_incomplete' });
    expect(err.message).toContain('review');
  });

  it('noEgress hides cloud models from requests and from defaults', () => {
    const s = {
      ...snap,
      policy: {
        ...snap.policy,
        noEgress: true,
        defaults: { ...snap.policy.defaults, agent: { provider: 'Anthropic', model: 'claude-test' } },
      },
    };
    expect(
      thrown(() =>
        resolveModel(s, { user: dev, requested: { provider: 'Anthropic', model: 'claude-test' }, taskClass: 'chat' }),
      ),
    ).toMatchObject({ status: 400 });
    expect(thrown(() => resolveModel(s, { user: dev, requested: null, taskClass: 'agent' }))).toMatchObject({
      status: 503,
    });
  });

  it('toModelInfo: model id as label, 128000 without a context window, static limits reused', () => {
    expect(toModelInfo(mdl('OpenAILike', 'corp-coder', 'B', null))).toEqual({
      name: 'corp-coder',
      label: 'corp-coder',
      provider: 'OpenAILike',
      maxTokenAllowed: 128000,
    });

    const s = LLMManager.getInstance().getProvider('OpenAI')!.staticModels[0];
    expect(toModelInfo({ ...mdl('OpenAI', s.name, 'A', 1000), label: 'X' })).toEqual({
      ...s,
      label: 'X',
      maxTokenAllowed: 1000,
    });
  });

  it('getLlmPolicy: no row -> byok default; a partial row is merged over it', async () => {
    const db = createTestD1();
    expect(await getLlmPolicy(db)).toEqual(DEFAULT_LLM_POLICY);
    await setOrgSetting(db, 'llm', { mode: 'org' }, 'u');
    expect(await getLlmPolicy(db)).toEqual({ mode: 'org', webTools: true, noEgress: false, defaults: {} });
  });

  it('validatePolicy', () => {
    expect(validatePolicy(snap, { ...snap.policy, mode: 'byok', noEgress: true })).toBe(
      POLICY_MESSAGES.noEgressNeedsOrg,
    );
    expect(validatePolicy(snap, { ...snap.policy, defaults: { ...snap.policy.defaults, review: undefined } })).toBe(
      POLICY_MESSAGES.noDefault('review'),
    );
    expect(
      validatePolicy(snap, {
        ...snap.policy,
        noEgress: true,
        defaults: { ...snap.policy.defaults, agent: { provider: 'Anthropic', model: 'claude-test' } },
      }),
    ).toBe(POLICY_MESSAGES.noDefault('agent'));
    expect(validatePolicy(snap, snap.policy)).toBeNull();
  });
});
