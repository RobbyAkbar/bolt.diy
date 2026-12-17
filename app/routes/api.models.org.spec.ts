import { createStaticHandler } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loader as checkEnvKey } from './api.check-env-key';
import { loader as configuredProviders } from './api.configured-providers';
import { loader as llmPolicy } from './api.llm.policy';
import { loader as me } from './api.me';
import { loader as models } from './api.models';
import { putOrgModel } from '~/lib/.server/org/llm-store';
import { asRole, createOrgTestEnv, seedOrgLlm } from '~/lib/.server/org/llm-test-kit';
import { setOrgSetting } from '~/lib/.server/org/settings';

const { queryRoute } = createStaticHandler([
  { path: '/api/models', loader: models as any },
  { path: '/api/models/:provider', loader: models as any },
  { path: '/api/check-env-key', loader: checkEnvKey },
  { path: '/api/configured-providers', loader: configuredProviders },
  { path: '/api/llm/policy', loader: llmPolicy },
  { path: '/api/me', loader: me },
]);

describe('model routes answer from the company policy', () => {
  let kit: ReturnType<typeof createOrgTestEnv>;

  const get = (path: string, headers: Record<string, string>, context: unknown = kit.context) =>
    queryRoute(new Request(`http://localhost${path}`, { headers }), {
      requestContext: context as any,
    }) as Promise<{ status: number; json(): Promise<any> }>;

  const names = (body: any) => body.modelList.map((m: any) => `${m.provider}/${m.name}`).sort();

  beforeEach(async () => {
    kit = createOrgTestEnv();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('no outbound');
      }),
    );
    await seedOrgLlm(kit.db);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('org: /api/models lists only allowed models and calls no provider', async () => {
    const body = await (await get('/api/models?providers=OpenAI,Groq', asRole('developer'))).json();

    expect(names(body)).toEqual(['Anthropic/claude-test', 'OpenAILike/corp-coder', 'OpenAILike/corp-small']);
    expect(body.providers.map((p: any) => p.name).sort()).toEqual(['Anthropic', 'OpenAILike']);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('org: /api/models/OpenAILike lists only that provider; a disabled model is not listed', async () => {
    await putOrgModel(kit.db, {
      provider: 'OpenAILike',
      model: 'corp-small',
      label: null,
      tier: 'C',
      contextWindow: 8192,
      enabled: false,
    });

    const body = await (await get('/api/models/OpenAILike', asRole('developer'))).json();

    expect(body.modelList.map((m: any) => m.name)).toEqual(['corp-coder']);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('org + noEgress: only local models', async () => {
    await setOrgSetting(kit.db, 'llm', { mode: 'org', noEgress: true, webTools: true, defaults: {} }, 'root');

    const body = await (await get('/api/models', asRole('developer'))).json();

    expect(names(body)).toEqual(['OpenAILike/corp-coder', 'OpenAILike/corp-small']);
  });

  it('byok: /api/models keeps the current shape', async () => {
    await setOrgSetting(kit.db, 'llm', { mode: 'byok' }, 'root');

    const body = await (await get('/api/models', asRole('developer'))).json();

    expect(body.providers.length).toBeGreaterThan(2);
    expect(body).toHaveProperty('modelList');
    expect(body).toHaveProperty('defaultProvider');
  });

  it('org: check-env-key and configured-providers answer from the policy', async () => {
    expect(await (await get('/api/check-env-key?provider=Anthropic', asRole('business'))).json()).toEqual({
      isSet: true,
    });
    expect(await (await get('/api/check-env-key?provider=OpenAI', asRole('business'))).json()).toEqual({
      isSet: false,
    });
    expect(await (await get('/api/check-env-key?provider=OpenAILike', asRole('business'))).json()).toEqual({
      isSet: true,
    });
    expect(
      (await (await get('/api/configured-providers', asRole('business'))).json()).providers.every(
        (p: any) => !p.isConfigured,
      ),
    ).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('/api/llm/policy: business cannot select, developer can; 404 outside server mode', async () => {
    const biz = await (await get('/api/llm/policy', asRole('business'))).json();

    expect(biz).toMatchObject({ mode: 'org', selectable: false, webTools: true, noEgress: false });
    expect(biz.models).toHaveLength(3);
    expect((await (await get('/api/llm/policy', asRole('developer'))).json()).selectable).toBe(true);

    const plain = { cloudflare: { env: {} } };

    expect((await get('/api/llm/policy', {}, Object.assign(Object.create(kit.context), plain))).status).toBe(404);
  });

  it('/api/llm/policy: starters is false in org mode until the admin switch, true in byok', async () => {
    expect((await (await get('/api/llm/policy', asRole('developer'))).json()).starters).toBe(false);

    await setOrgSetting(kit.db, 'templates', { publicStarters: true }, 'root');
    expect((await (await get('/api/llm/policy', asRole('developer'))).json()).starters).toBe(true);

    await setOrgSetting(kit.db, 'templates', { publicStarters: false }, 'root');
    await setOrgSetting(kit.db, 'llm', { mode: 'byok' }, 'root');
    expect((await (await get('/api/llm/policy', asRole('developer'))).json()).starters).toBe(true);
  });

  it('/api/me: features.orgModels follows the mode', async () => {
    expect((await (await get('/api/me', asRole('developer'))).json()).features.orgModels).toBe(true);

    await setOrgSetting(kit.db, 'llm', { mode: 'byok' }, 'root');

    expect((await (await get('/api/me', asRole('developer'))).json()).features.orgModels).toBe(false);
  });
});
