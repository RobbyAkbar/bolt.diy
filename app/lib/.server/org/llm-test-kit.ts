/* Test-only helpers for the org model policy (plan S3). Imported by specs only, never by app code. */
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { RouterContextProvider } from 'react-router';
import { vi } from 'vitest';
import { putOrgModel, putOrgProvider, setOrgProviderKey } from './llm-store';
import type { LlmPolicy } from './model-policy';
import { setOrgSetting } from './settings';
import { createTestR2 } from '~/lib/.server/history/test-r2';
import { resolveUserId } from '~/lib/.server/history/users';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { putSecret, putSettings } from '~/lib/.server/settings/store';
import { createTestD1 } from '~/lib/.server/usage/test-d1';
import { PROVIDER_LIST } from '~/utils/constants';

export const TEST_MASTER_KEY = Buffer.alloc(32, 7).toString('base64');
export const USER_KEY = 'sk-user-000000000009';

const testMasterKey = async () =>
  (await loadMasterKey({ cloudflare: { env: { SECRETS_ENCRYPTION_KEY: TEST_MASTER_KEY } } }))!;

/**
 * Server-mode env + router context sharing the SAME env object (mutations are seen by the next request).
 * Stubs the AUTH_* / key process env vars readEnv falls back to; call `vi.unstubAllEnvs()` in afterEach.
 */
export function createOrgTestEnv() {
  for (const key of ['AUTH_USER_HEADER', 'AUTH_PROVIDER', 'ADMIN_USERS', 'SECRETS_ENCRYPTION_KEY']) {
    vi.stubEnv(key, '');
  }

  const db = createTestD1();
  const pending: Promise<unknown>[] = [];

  const env: Record<string, any> = {
    AUTH_USER_HEADER: 'X-Auth-User',
    AUTH_PROVIDER: 'oidc',
    ADMIN_USERS: 'root',
    SECRETS_ENCRYPTION_KEY: TEST_MASTER_KEY,
    USAGE_DB: db,
    HISTORY_BLOBS: createTestR2(),
  };
  const ctx = {
    waitUntil: (p: Promise<unknown>) => {
      pending.push(p);
    },
    passThroughOnException: () => undefined,
  };

  const context = Object.assign(new RouterContextProvider(), { clientAddress: '127.0.0.1', cloudflare: { env, ctx } });

  return { db, env, context, pending };
}

/** Identity headers; developer is a role only through the `devs` group mapping (oidc mode). */
export function asRole(role: 'admin' | 'developer' | 'business', name?: string): Record<string, string> {
  if (role === 'admin') {
    return { 'X-Auth-User': 'root' };
  }

  return role === 'developer'
    ? { 'X-Auth-User': name ?? 'dev1', 'X-Auth-Groups': 'devs' }
    : { 'X-Auth-User': name ?? 'biz1' };
}

/** The user id requireUser will resolve for this subject (the kit runs AUTH_PROVIDER=oidc). */
export const userIdOf = (db: D1Database, subject: string) => resolveUserId(db, 'oidc', subject);

/** Org policy fixture: OpenAILike (local, internal baseUrl) + Anthropic (cloud), both keyed. */
export async function seedOrgLlm(db: D1Database, policy: Partial<LlmPolicy> = {}): Promise<void> {
  const mk = await testMasterKey();

  await putOrgProvider(db, {
    provider: 'OpenAILike',
    enabled: true,
    baseUrl: 'http://llm.internal:8000/v1',
    dataLocation: 'local',
  });
  await putOrgProvider(db, { provider: 'Anthropic', enabled: true, baseUrl: null, dataLocation: 'cloud' });
  await db.prepare("INSERT INTO role_mappings (grp, role) VALUES ('devs', 'developer')").run();

  const model = (provider: string, name: string, tier: 'A' | 'B' | 'C', contextWindow: number) =>
    putOrgModel(db, { provider, model: name, label: null, tier, contextWindow, enabled: true });
  await model('OpenAILike', 'corp-coder', 'B', 32768);
  await model('OpenAILike', 'corp-small', 'C', 8192);
  await model('Anthropic', 'claude-test', 'A', 200000);

  await setOrgProviderKey(db, mk, 'OpenAILike', 'sk-org-local-000000000001');
  await setOrgProviderKey(db, mk, 'Anthropic', 'sk-org-cloud-000000000002');

  const coder = { provider: 'OpenAILike', model: 'corp-coder' };

  const value: LlmPolicy = {
    mode: 'org',
    noEgress: false,
    webTools: true,
    defaults: { agent: coder, chat: coder, review: coder, utility: { provider: 'OpenAILike', model: 'corp-small' } },
    ...policy,
  };
  await setOrgSetting(db, 'llm', value, 'root');
}

/** A user with their own key and a baseUrl pointing elsewhere: org mode must ignore both. */
export async function makeHostile(db: D1Database, subject: string): Promise<void> {
  const userId = await userIdOf(db, subject);
  await putSecret(db, await testMasterKey(), userId, 'OpenAILike', USER_KEY);
  await putSettings(db, userId, { providers: { OpenAILike: { enabled: true, baseUrl: 'https://evil.example/v1' } } });
}

/** Spies on the provider's getModelInstance; the mock answers `ok` and finishes with `stop`. Restore with vi.restoreAllMocks(). */
export function mockProvider(name: string) {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, reasoning: 0, text: 1 },
  };

  const finishReason = { unified: 'stop' as const, raw: 'stop' };

  const model = new MockLanguageModelV4({
    doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason, usage, warnings: [] }),
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: 'ok' },
          { type: 'text-end' as const, id: 't' },
          { type: 'finish' as const, finishReason, usage },
        ],
      }),
    }),
  });

  const spy = vi
    .spyOn(
      PROVIDER_LIST.find((p) => p.name === name)!,
      'getModelInstance',
    )
    .mockReturnValue(model);

  return { spy, model };
}
