import { createStaticHandler } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { action as chatAction } from './api.chat';
import { loader as githubTemplateLoader } from './api.github-template';
import { action as llmcallAction } from './api.llmcall';
import { action as webSearchAction } from './api.web-search';
import { asRole, createOrgTestEnv, mockProvider, seedOrgLlm } from '~/lib/.server/org/llm-test-kit';
import { POLICY_MESSAGES } from '~/lib/.server/org/model-policy';
import { STARTER_TEMPLATES } from '~/utils/constants';

const { queryRoute } = createStaticHandler([
  { path: '/api/chat', action: chatAction },
  { path: '/api/llmcall', action: llmcallAction },
  { path: '/api/web-search', action: webSearchAction },
  { path: '/api/github-template', loader: githubTemplateLoader },
]);

const chat = (text: string) => ({
  messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text }] }],
});

describe('noEgress and webTools are enforced on the server', () => {
  let kit: ReturnType<typeof createOrgTestEnv>;
  let openAILike: ReturnType<typeof mockProvider>;
  let anthropic: ReturnType<typeof mockProvider>;

  const outbound: string[] = [];

  const post = (path: string, body: unknown, headers: Record<string, string>) =>
    queryRoute(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
      { requestContext: kit.context },
    ) as Promise<Response>;

  const get = (path: string, headers: Record<string, string>) =>
    queryRoute(new Request(`http://localhost${path}`, { headers }), {
      requestContext: kit.context,
    }) as Promise<Response>;

  beforeEach(() => {
    outbound.length = 0;
    kit = createOrgTestEnv();
    openAILike = mockProvider('OpenAILike');
    anthropic = mockProvider('Anthropic');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: any) => {
        outbound.push(String(input?.url ?? input));
        throw new Error('blocked in test');
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('noEgress on', () => {
    beforeEach(() => seedOrgLlm(kit.db, { noEgress: true }));
    afterEach(() => expect(outbound).toEqual([]));

    it('web search, web fetch and public templates are refused before any fetch', async () => {
      const search = await post('/api/web-search', { operation: 'search', query: 'x' }, asRole('developer'));
      expect(search.status).toBe(403);
      expect(await search.json()).toEqual({ error: POLICY_MESSAGES.webToolsOff });

      expect((await post('/api/web-search', { url: 'https://example.com' }, asRole('developer'))).status).toBe(403);

      const tpl = await get(
        `/api/github-template?repo=${encodeURIComponent(STARTER_TEMPLATES[0].githubRepo)}`,
        asRole('developer'),
      );
      expect(tpl.status).toBe(403);
      expect(await tpl.json()).toEqual({ error: POLICY_MESSAGES.templatesOff });
    });

    it('a cloud model is refused even though its provider is enabled', async () => {
      expect(
        (
          await post(
            '/api/llmcall',
            { message: 'hi', model: 'claude-test', provider: { name: 'Anthropic' } },
            asRole('developer'),
          )
        ).status,
      ).toBe(400);
      expect(anthropic.spy).not.toHaveBeenCalled();
    });

    it('build chat gets no web tools even when the client asks for them, and is configured only with the local base URL', async () => {
      const res = await post(
        '/api/chat',
        {
          ...chat('[Model: corp-coder]\n\n[Provider: OpenAILike]\n\nhi'),
          chatMode: 'build',
          webSearchEnabled: true,
          connectorEnabled: { browserUseCloud: true },
        },
        asRole('developer'),
      );
      await res.text();

      const call = openAILike.model.doStreamCalls[0];
      expect((call.tools ?? []).filter((t: any) => /^web_/.test(t.name))).toEqual([]);
      expect(JSON.stringify(call.prompt)).toContain('No web research tools are available');

      // The cloud provider and its key never reach provider code.
      const arg = openAILike.spy.mock.calls[0][0] as any;
      expect(arg.providerSettings).toEqual({
        OpenAILike: { enabled: true, baseUrl: 'http://llm.internal:8000/v1' },
      });
      expect(Object.keys(arg.apiKeys)).toEqual(['OpenAILike']);
    });
  });

  it('webTools=false without noEgress: web search refused, cloud models still allowed', async () => {
    await seedOrgLlm(kit.db, { webTools: false });

    const search = await post('/api/web-search', { operation: 'search', query: 'x' }, asRole('developer'));
    expect(search.status).toBe(403);
    expect(await search.json()).toEqual({ error: POLICY_MESSAGES.webToolsOff });
    expect(outbound).toEqual([]);

    const res = await post(
      '/api/llmcall',
      { message: 'hi', model: 'claude-test', provider: { name: 'Anthropic' }, streamOutput: true },
      asRole('developer'),
    );
    await res.text();
    expect(res.status).toBe(200);
  });

  it('policy allows web tools: /api/web-search is not refused by policy', async () => {
    await seedOrgLlm(kit.db);

    const res = await post('/api/web-search', { operation: 'search', query: 'x' }, asRole('developer'));
    expect(res.status).toBe(502);
    expect(outbound.length).toBeGreaterThan(0);
  });
});
