import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { putQuota } from './llm-store';
import { asRole, createOrgTestEnv, makeHostile, seedOrgLlm, USER_KEY, userIdOf } from './llm-test-kit';
import { authorizeLlm, POLICY_MESSAGES, type LlmGrant } from './model-policy';
import { recordUsage } from '~/lib/.server/usage/store';

const req = (headers: Record<string, string> = {}) => new Request('http://localhost/api/chat', { headers });

describe('authorizeLlm', () => {
  let kit: ReturnType<typeof createOrgTestEnv>;

  beforeEach(() => {
    kit = createOrgTestEnv();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('outside server mode → byok grant, no user id', async () => {
    const g = (await authorizeLlm(
      req(),
      { cloudflare: { env: {} } },
      { requested: null, taskClass: 'agent' },
    )) as LlmGrant;
    expect(g).toMatchObject({ mode: 'byok', userId: null, webTools: true });
    expect(g.pin).toBeUndefined();
  });

  it('server mode without a stored policy → byok with the account key', async () => {
    await makeHostile(kit.db, 'dev1');

    const g = (await authorizeLlm(req(asRole('developer')), kit.context, {
      requested: { provider: 'OpenAILike', model: 'x' },
      taskClass: 'agent',
    })) as LlmGrant;
    expect(g.apiKeys.OpenAILike).toBe(USER_KEY);
    expect(g.keySource).toBe('user');
    expect(g.pin).toBeUndefined();
  });

  it('org mode ignores the user key and the user baseUrl', async () => {
    await seedOrgLlm(kit.db);
    await makeHostile(kit.db, 'dev1');

    const g = (await authorizeLlm(req(asRole('developer')), kit.context, {
      requested: { provider: 'OpenAILike', model: 'corp-coder' },
      taskClass: 'agent',
    })) as LlmGrant;
    expect(g.apiKeys).toEqual({ OpenAILike: 'sk-org-local-000000000001', Anthropic: 'sk-org-cloud-000000000002' });
    expect(g.providerSettings.OpenAILike).toEqual({ enabled: true, baseUrl: 'http://llm.internal:8000/v1' });
    expect(JSON.stringify(g)).not.toMatch(/sk-user|evil\.example/);
    expect(g).toMatchObject({ mode: 'org', keySource: 'server', tier: 'B', contextWindow: 32768, projectId: null });
    expect(g.pin).toMatchObject({ provider: 'OpenAILike', model: 'corp-coder' });
    expect(g.utilityPin!.model).toBe('corp-small');
  });

  it('quota exceeded → 429 with the friendly message and one audit row', async () => {
    await seedOrgLlm(kit.db);

    const userId = await userIdOf(kit.db, 'biz1');
    await putQuota(kit.db, { scope: 'user', scopeId: userId, tokenLimit: 10 });
    await recordUsage(kit.db, {
      ts: new Date().toISOString(),
      user: 'biz1',
      endpoint: 'chat',
      provider: 'OpenAILike',
      model: 'corp-coder',
      keySource: 'server',
      tokens: { totalTokens: 10 },
      userId,
    });

    const res = (await authorizeLlm(req(asRole('business')), kit.context, {
      requested: null,
      taskClass: 'agent',
    })) as Response;
    expect(res.status).toBe(429);
    expect(((await res.json()) as any).message).toBe(POLICY_MESSAGES.quotaExceeded);
    expect(
      (await kit.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'llm.quota_exceeded'").first<any>()).n,
    ).toBe(1);
  });

  it('org key unreadable under the current master key → 503, never a fallback', async () => {
    await seedOrgLlm(kit.db);
    kit.env.SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64');

    const res = (await authorizeLlm(req(asRole('developer')), kit.context, {
      requested: { provider: 'OpenAILike', model: 'corp-coder' },
      taskClass: 'agent',
    })) as Response;
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).message).toBe(POLICY_MESSAGES.keyUnreadable('OpenAILike'));
  });

  it('org key that fails to decrypt under a matching fingerprint → 503, never the env key', async () => {
    await seedOrgLlm(kit.db);

    // key_fp stays as is: only the ciphertext is corrupt, so the fingerprint check alone cannot catch it.
    await kit.db
      .prepare("UPDATE org_providers SET ciphertext = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAA' WHERE provider = 'OpenAILike'")
      .run();

    const res = (await authorizeLlm(req(asRole('developer')), kit.context, {
      requested: { provider: 'OpenAILike', model: 'corp-coder' },
      taskClass: 'agent',
    })) as Response;

    const body = await res.text();
    expect(res.status).toBe(503);
    expect(JSON.parse(body).message).toBe(POLICY_MESSAGES.keyUnreadable('OpenAILike'));
    expect(body).not.toMatch(/sk-/);
  });
});
