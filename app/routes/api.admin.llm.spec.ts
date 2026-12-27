import { APICallError } from 'ai';
import { createStaticHandler } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loader as modelsPageLoader } from './admin.models';
import { action as llmAction, loader as llmLoader } from './api.admin.llm';
import { action as modelsAction } from './api.admin.llm.models';
import { action as providerAction } from './api.admin.llm.providers.$provider';
import { action as quotasAction } from './api.admin.llm.quotas';
import { asRole, createOrgTestEnv, mockProvider, seedOrgLlm, userIdOf } from '~/lib/.server/org/llm-test-kit';
import { POLICY_MESSAGES } from '~/lib/.server/org/model-policy';
import { setOrgSetting } from '~/lib/.server/org/settings';

const { queryRoute } = createStaticHandler([
  { path: '/api/admin/llm', loader: llmLoader, action: llmAction },
  { path: '/api/admin/llm/providers/:provider', action: providerAction },
  { path: '/api/admin/llm/models', action: modelsAction },
  { path: '/api/admin/llm/quotas', action: quotasAction },
]);

const ROUTES: [string, string][] = [
  ['GET', '/api/admin/llm'],
  ['PUT', '/api/admin/llm'],
  ['PUT', '/api/admin/llm/providers/Groq'],
  ['POST', '/api/admin/llm/providers/Groq'],
  ['PUT', '/api/admin/llm/models'],
  ['DELETE', '/api/admin/llm/models'],
  ['PUT', '/api/admin/llm/quotas'],
  ['DELETE', '/api/admin/llm/quotas'],
];

describe('admin llm api', () => {
  let kit: ReturnType<typeof createOrgTestEnv>;

  const send = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = asRole('admin'),
    context: unknown = kit.context,
  ) =>
    queryRoute(
      new Request(`http://localhost${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { requestContext: context as any },
    ) as Promise<Response>;

  const state = async () => (await send('GET', '/api/admin/llm')).json() as Promise<any>;

  const auditRows = async (action: string) =>
    (await kit.db.prepare('SELECT detail FROM audit_log WHERE action = ?').bind(action).all()).results;

  const groq = { enabled: true, baseUrl: null, dataLocation: 'cloud' };

  beforeEach(async () => {
    kit = createOrgTestEnv();
    await seedOrgLlm(kit.db);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(ROUTES)('%s %s → 403 for a developer and 404 outside server mode', async (method, path) => {
    const body = method === 'GET' ? undefined : {};

    expect((await send(method, path, body, asRole('developer'))).status).toBe(403);

    const { AUTH_USER_HEADER: _omit, ...rest } = kit.env;

    const plain = Object.assign(Object.create(Object.getPrototypeOf(kit.context)), kit.context, {
      cloudflare: { env: rest, ctx: kit.context.cloudflare.ctx },
    });
    vi.stubEnv('AUTH_USER_HEADER', '');

    expect((await send(method, path, body, asRole('admin'), plain)).status).toBe(404);
  });

  it('loader /admin/models → 403 for a developer, 404 outside server mode', async () => {
    const run = async (headers: Record<string, string>, context: unknown) => {
      try {
        return await modelsPageLoader({
          request: new Request('http://localhost/admin/models', { headers }),
          context,
          params: {},
        } as any);
      } catch (error) {
        if (error instanceof Response) {
          return error;
        }

        throw error;
      }
    };

    expect(await run(asRole('admin'), kit.context)).toBeNull();
    expect(((await run(asRole('developer'), kit.context)) as Response).status).toBe(403);

    const { AUTH_USER_HEADER: _omit, ...rest } = kit.env;

    const plain = Object.assign(Object.create(Object.getPrototypeOf(kit.context)), kit.context, {
      cloudflare: { env: rest, ctx: kit.context.cloudflare.ctx },
    });
    vi.stubEnv('AUTH_USER_HEADER', '');

    expect(((await run(asRole('admin'), plain)) as Response).status).toBe(404);
  });

  it('GET returns the state, including the allowed models and known providers', async () => {
    const s = await state();

    expect(s.keysEnabled).toBe(true);
    expect(s.policy.mode).toBe('org');
    expect(s.knownProviders.map((p: any) => p.name)).toContain('Groq');
    expect(s.users.length).toBeGreaterThanOrEqual(0);
    expect(s.allowed).toEqual([
      { provider: 'Anthropic', model: 'claude-test' },
      { provider: 'OpenAILike', model: 'corp-coder' },
      { provider: 'OpenAILike', model: 'corp-small' },
    ]);

    await send('PUT', '/api/admin/llm/models', {
      provider: 'Anthropic',
      model: 'claude-test',
      label: null,
      tier: 'A',
      contextWindow: 200000,
      enabled: false,
    });

    expect((await state()).allowed).toEqual([
      { provider: 'OpenAILike', model: 'corp-coder' },
      { provider: 'OpenAILike', model: 'corp-small' },
    ]);
  });

  it('state never contains key material', async () => {
    expect(JSON.stringify(await state())).not.toMatch(/sk-org|ciphertext|"iv"/);
  });

  it('provider key: set → masked, omitted → kept, null → deleted; the audit detail has no key', async () => {
    const find = async () => (await state()).providers.find((p: any) => p.provider === 'Groq');

    expect((await send('PUT', '/api/admin/llm/providers/Groq', { ...groq, key: 'gsk-org-00000000zzzz' })).status).toBe(
      200,
    );
    expect(await find()).toMatchObject({ hasKey: true, last4: 'zzzz' });

    await send('PUT', '/api/admin/llm/providers/Groq', groq);
    expect(await find()).toMatchObject({ hasKey: true });

    await send('PUT', '/api/admin/llm/providers/Groq', { ...groq, key: null });
    expect(await find()).toMatchObject({ hasKey: false });

    const rows = await auditRows('llm.provider_changed');

    expect(rows).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toContain('gsk-org');
    expect(rows.map((r: any) => JSON.parse(r.detail).key)).toEqual(['set', 'unchanged', 'deleted']);
  });

  it('a key without a master key → 503', async () => {
    delete kit.env.SECRETS_ENCRYPTION_KEY;

    expect((await send('PUT', '/api/admin/llm/providers/Groq', { ...groq, key: 'gsk-org-00000000zzzz' })).status).toBe(
      503,
    );
  });

  it.each([
    ['openai', { enabled: true, baseUrl: null, dataLocation: 'cloud' }],
    ['Ollama', { enabled: true, baseUrl: null, dataLocation: 'local' }],
    ['Ollama', { enabled: true, baseUrl: 'ftp://x', dataLocation: 'local' }],
  ])('PUT provider %s %j → 400', async (name, body) => {
    expect((await send('PUT', `/api/admin/llm/providers/${name}`, body)).status).toBe(400);
  });

  it('PUT a provider that ignores base URLs with a base URL (local) → 400, no row written', async () => {
    const res = await send('PUT', '/api/admin/llm/providers/OpenAI', {
      enabled: true,
      baseUrl: 'http://llm.internal/v1',
      dataLocation: 'local',
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toMatch(/base URL/);
    expect((await state()).providers.find((p: any) => p.provider === 'OpenAI')).toBeUndefined();
  });

  it('noEgress on: a cloud provider cannot be enabled or tested, and nothing is fetched', async () => {
    const anthropic = mockProvider('Anthropic');
    await setOrgSetting(kit.db, 'llm', { ...(await state()).policy, noEgress: true }, 'root');

    expect((await send('PUT', '/api/admin/llm/providers/Groq', groq)).status).toBe(400);
    expect((await send('POST', '/api/admin/llm/providers/Anthropic', { model: 'claude-test' })).status).toBe(400);
    expect(anthropic.spy).not.toHaveBeenCalled();
  });

  it('switching to org needs four allowed defaults; success is audited', async () => {
    const coder = { provider: 'OpenAILike', model: 'corp-coder' };
    const defaults = { agent: coder, chat: coder, utility: coder };
    const policy = { mode: 'org', noEgress: false, webTools: true };

    const bad = await send('PUT', '/api/admin/llm', { ...policy, defaults });

    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error).toBe(POLICY_MESSAGES.noDefault('review'));

    expect((await send('PUT', '/api/admin/llm', { ...policy, defaults: { ...defaults, review: coder } })).status).toBe(
      200,
    );
    expect(await auditRows('llm.policy_changed')).toHaveLength(1);
  });

  it('noEgress with a cloud default → 400; byok with noEgress → 400', async () => {
    const cloud = { provider: 'Anthropic', model: 'claude-test' };
    const defaults = { agent: cloud, chat: cloud, review: cloud, utility: cloud };

    const a = await send('PUT', '/api/admin/llm', { mode: 'org', noEgress: true, webTools: true, defaults });

    expect(((await a.json()) as any).error).toBe(POLICY_MESSAGES.noDefault('agent'));

    const b = await send('PUT', '/api/admin/llm', { mode: 'byok', noEgress: true, webTools: true, defaults: {} });

    expect(((await b.json()) as any).error).toBe(POLICY_MESSAGES.noEgressNeedsOrg);
  });

  it('a model or provider that backs a class default cannot be disabled or deleted in org mode', async () => {
    expect(
      (
        await send('PUT', '/api/admin/llm/models', {
          provider: 'OpenAILike',
          model: 'corp-small',
          label: null,
          tier: 'C',
          contextWindow: 8192,
          enabled: false,
        })
      ).status,
    ).toBe(400);
    expect(
      (await send('DELETE', '/api/admin/llm/models', { provider: 'OpenAILike', model: 'corp-small' })).status,
    ).toBe(400);
    expect(
      (
        await send('PUT', '/api/admin/llm/providers/OpenAILike', {
          enabled: false,
          baseUrl: 'http://llm.internal:8000/v1',
          dataLocation: 'local',
        })
      ).status,
    ).toBe(400);
  });

  it('model ids with slash and colon survive PUT and DELETE', async () => {
    const id = 'meta-llama/llama-3.1-8b:free';
    const has = async () => (await state()).models.some((m: any) => m.model === id);

    expect((await send('PUT', '/api/admin/llm/providers/OpenRouter', groq)).status).toBe(200);
    expect(
      (
        await send('PUT', '/api/admin/llm/models', {
          provider: 'OpenRouter',
          model: id,
          label: null,
          tier: 'C',
          contextWindow: null,
          enabled: true,
        })
      ).status,
    ).toBe(200);
    expect(await has()).toBe(true);

    expect((await send('DELETE', '/api/admin/llm/models', { provider: 'OpenRouter', model: id })).status).toBe(200);
    expect(await has()).toBe(false);
  });

  it('a model of a provider without a row → 400', async () => {
    const res = await send('PUT', '/api/admin/llm/models', {
      provider: 'Groq',
      model: 'x',
      label: null,
      tier: 'C',
      contextWindow: null,
      enabled: true,
    });

    expect(res.status).toBe(400);
  });

  it.each([-1, 1.5, '10'])('quota tokenLimit %j → 400', async (tokenLimit) => {
    expect(
      (await send('PUT', '/api/admin/llm/quotas', { scope: 'role', scopeId: 'business', tokenLimit })).status,
    ).toBe(400);
  });

  it('quota: 0 is accepted, unknown role or user → 400, global scopeId becomes *; audited', async () => {
    const put = (scope: string, scopeId: string) =>
      send('PUT', '/api/admin/llm/quotas', { scope, scopeId, tokenLimit: 0 });

    expect((await put('role', 'business')).status).toBe(200);
    expect((await put('role', 'guest')).status).toBe(400);
    expect((await put('user', 'nope')).status).toBe(400);
    expect((await put('global', 'x')).status).toBe(200);
    expect((await state()).quotas).toContainEqual({ scope: 'global', scopeId: '*', tokenLimit: 0 });
    expect(await auditRows('llm.quota_changed')).toHaveLength(2);

    const id = await userIdOf(kit.db, 'root');
    await send('GET', '/api/admin/llm');

    expect((await put('user', id)).status).toBe(200);

    const del = await send('DELETE', '/api/admin/llm/quotas', { scope: 'role', scopeId: 'business' });

    expect(del.status).toBe(200);
    expect((await state()).quotas.some((q: any) => q.scope === 'role')).toBe(false);
  });

  it('test connection reports ok, and a safe error', async () => {
    const { spy, model } = mockProvider('OpenAILike');
    const url = '/api/admin/llm/providers/OpenAILike';

    expect(await (await send('POST', url, { model: 'corp-small' })).json()).toEqual({ ok: true });

    spy.mockImplementation(() => {
      throw new Error('bad key sk-org-local-000000000001');
    });

    const res = await send('POST', url, { model: 'corp-small' });
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(JSON.parse(text).ok).toBe(false);
    expect(text).not.toContain('sk-org');
    void model;
  });

  it('a failed test connection tells the admin the provider status and message, with the key masked', async () => {
    const { spy } = mockProvider('OpenAILike');

    spy.mockImplementation(() => {
      throw new APICallError({
        message: 'The chatCompletion operation does not work with this model (key sk-org-local-000000000001).',
        url: 'https://llm.corp.example/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 400,
      });
    });

    const { error } = (await (await send('POST', '/api/admin/llm/providers/OpenAILike', { model: 'x' })).json()) as any;

    expect(error).toContain('(HTTP 400: The chatCompletion operation does not work with this model (key ***).)');
    expect(error).not.toContain('sk-org');
  });
});
