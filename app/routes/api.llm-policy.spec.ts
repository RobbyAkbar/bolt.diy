import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { createStaticHandler } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { action as chatAction } from './api.chat';
import { action as enhancerAction } from './api.enhancer';
import { action as llmcallAction } from './api.llmcall';
import { putQuota } from '~/lib/.server/org/llm-store';
import {
  asRole,
  createOrgTestEnv,
  makeHostile,
  mockProvider,
  seedOrgLlm,
  TEST_MASTER_KEY,
  USER_KEY,
  userIdOf,
} from '~/lib/.server/org/llm-test-kit';
import { POLICY_MESSAGES } from '~/lib/.server/org/model-policy';
import { createProject, setMember } from '~/lib/.server/projects/store';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { putSecret } from '~/lib/.server/settings/store';
import { recordUsage } from '~/lib/.server/usage/store';
import { LLMManager } from '~/lib/modules/llm/manager';
import { PROVIDER_LIST } from '~/utils/constants';

const { queryRoute } = createStaticHandler([
  { path: '/api/chat', action: chatAction },
  { path: '/api/enhancer', action: enhancerAction },
  { path: '/api/llmcall', action: llmcallAction },
]);

const chat = (text: string) => ({
  messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text }] }],
  chatMode: 'discuss',
});

describe('LLM routes enforce the org model policy', () => {
  let kit: ReturnType<typeof createOrgTestEnv>;
  let openAILike: ReturnType<typeof mockProvider>;
  let anthropic: ReturnType<typeof mockProvider>;
  let openAI: ReturnType<typeof mockProvider>;

  const post = (path: string, body: unknown, headers: Record<string, string>) =>
    queryRoute(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
      { requestContext: kit.context },
    ) as Promise<Response>;

  beforeEach(() => {
    kit = createOrgTestEnv();
    openAILike = mockProvider('OpenAILike');
    anthropic = mockProvider('Anthropic');
    openAI = mockProvider('OpenAI');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('org mode', () => {
    beforeEach(() => seedOrgLlm(kit.db));

    it.each([
      ['/api/chat', chat('[Model: gpt-4o]\n\n[Provider: OpenAI]\n\nhi')],
      ['/api/llmcall', { message: 'hi', model: 'gpt-4o', provider: { name: 'OpenAI' } }],
      ['/api/enhancer', { message: 'hi', model: 'gpt-4o', provider: { name: 'OpenAI' } }],
    ])(
      'org: developer editing the request to a model outside the allowlist → 400 on %s, no model call',
      async (path, body) => {
        const res = await post(path, body, asRole('developer'));
        expect(res.status).toBe(400);
        expect(((await res.json()) as any).message).toBe(POLICY_MESSAGES.modelNotAllowed('OpenAI', 'gpt-4o'));

        for (const p of [openAILike, anthropic, openAI]) {
          expect(p.spy).not.toHaveBeenCalled();
        }
      },
    );

    const bizCall = () =>
      post(
        '/api/llmcall',
        { message: 'hi', model: 'claude-test', provider: { name: 'Anthropic' }, streamOutput: true },
        asRole('business'),
      );

    it('org: business sending another allowed model still gets the class default', async () => {
      await (await bizCall()).text();
      expect((openAILike.spy.mock.calls[0][0] as any).model).toBe('corp-small');
      expect(anthropic.spy).not.toHaveBeenCalled();
    });

    it('org: the user key and baseUrl never reach the provider', async () => {
      await makeHostile(kit.db, 'dev1');

      const res = await post(
        '/api/enhancer',
        { message: 'hi', model: 'corp-coder', provider: { name: 'OpenAILike' } },
        asRole('developer'),
      );

      // The enhancer body is a string stream (pre-existing): Node's Response cannot read it, so only the status is checked.
      expect(res.status).toBe(200);

      const arg = openAILike.spy.mock.calls[0][0] as any;
      expect(arg.apiKeys.OpenAILike).toBe('sk-org-local-000000000001');
      expect(arg.providerSettings.OpenAILike.baseUrl).toBe('http://llm.internal:8000/v1');
    });

    it('org: a chat message without a [Model:] marker uses the class default, not DEFAULT_MODEL', async () => {
      const res = await post('/api/chat', chat('hi'), asRole('developer'));
      await res.text();
      expect(res.status).toBe(200);
      expect((openAILike.spy.mock.calls[0][0] as any).model).toBe('corp-coder');
    });

    it('org: non-stream llmcall uses the pinned model without listing provider models', async () => {
      const listing = vi.spyOn(LLMManager.prototype, 'updateModelList');

      const res = await post(
        '/api/llmcall',
        { message: 'hi', model: 'corp-coder', provider: { name: 'OpenAILike' }, streamOutput: false },
        asRole('developer'),
      );
      await res.text();
      expect(res.status).toBe(200);
      expect(listing).not.toHaveBeenCalled();
      expect((openAILike.spy.mock.calls[0][0] as any).model).toBe('corp-coder');
    });

    it('usage row carries user_id, project_id and task_class', async () => {
      await (await bizCall()).text();
      await Promise.all(kit.pending);
      expect(
        await kit.db.prepare('SELECT user_id, project_id, task_class, provider, model, key_source FROM usage').first(),
      ).toEqual({
        user_id: await userIdOf(kit.db, 'biz1'),
        project_id: null,
        task_class: 'utility',
        provider: 'OpenAILike',
        model: 'corp-small',
        key_source: 'server',
      });
    });

    it('a chat stream aborted mid-way still records a usage row', async () => {
      const controller = new AbortController();

      // The model emits one delta and then hangs until the request is aborted.
      openAILike.spy.mockReturnValue(
        new MockLanguageModelV4({
          doStream: async ({ abortSignal }) => ({
            stream: new ReadableStream({
              start(c) {
                c.enqueue({ type: 'text-start', id: 't' });
                c.enqueue({ type: 'text-delta', id: 't', delta: 'partial' });
                abortSignal?.addEventListener('abort', () => c.error(abortSignal.reason));
              },
            }),
          }),
        }) as any,
      );

      const res = (await queryRoute(
        new Request('http://localhost/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...asRole('developer') },
          body: JSON.stringify(chat('hi')),
          signal: controller.signal,
        }),
        { requestContext: kit.context },
      )) as Response;

      const reader = res.body!.getReader();

      let seen = '';

      while (!seen.includes('partial')) {
        seen += new TextDecoder().decode((await reader.read()).value);
      }

      controller.abort();
      await reader.cancel().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await Promise.all(kit.pending);

      expect(await kit.db.prepare('SELECT endpoint, user_id FROM usage').first()).toEqual({
        endpoint: 'chat',
        user_id: await userIdOf(kit.db, 'dev1'),
      });
      expect(await kit.db.prepare('SELECT COUNT(*) AS n FROM usage').first()).toEqual({ n: 1 });
    });

    it('a stop during the continuation hand-off records one row with the first segment counted once', async () => {
      const controller = new AbortController();

      const usage = {
        inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 3, reasoning: 0, text: 3 },
      };

      // Segment 1 ends on the token limit; the request is stopped while segment 2 is being set up.
      const segment1 = new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start' as const, id: 't' },
              { type: 'text-delta' as const, id: 't', delta: 'part one' },
              { type: 'text-end' as const, id: 't' },
              { type: 'finish' as const, finishReason: { unified: 'length' as const, raw: 'length' }, usage },
            ],
          }),
        }),
      });
      openAILike.spy.mockReturnValueOnce(segment1 as any).mockImplementation(() => {
        controller.abort();
        return segment1 as any;
      });

      const res = (await queryRoute(
        new Request('http://localhost/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...asRole('developer') },
          body: JSON.stringify(chat('hi')),
          signal: controller.signal,
        }),
        { requestContext: kit.context },
      )) as Response;

      await res.text().catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await Promise.all(kit.pending);

      expect(openAILike.spy).toHaveBeenCalledTimes(2);
      expect(
        (await kit.db.prepare('SELECT input_tokens, output_tokens, total_tokens FROM usage').all()).results,
      ).toEqual([{ input_tokens: 5, output_tokens: 3, total_tokens: 8 }]);
    });

    it('quota at the limit → 429 on /api/chat before any model call', async () => {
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

      const res = await post('/api/chat', chat('hi'), asRole('business'));
      expect(res.status).toBe(429);
      expect(((await res.json()) as any).message).toBe(POLICY_MESSAGES.quotaExceeded);

      for (const p of [openAILike, anthropic, openAI]) {
        expect(p.spy).not.toHaveBeenCalled();
      }
    });
  });

  describe('project scope (S2): only a checked projectId reaches the usage row', () => {
    beforeEach(() => seedOrgLlm(kit.db));

    const projectOf = async (owner: string) =>
      (await createProject(kit.db, { name: 'Gudang', ownerId: await userIdOf(kit.db, owner) })).id;

    it('a member chatting with projectId writes it to usage.project_id', async () => {
      const projectId = await projectOf('biz1');
      const res = await post('/api/chat', { ...chat('hi'), projectId }, asRole('business'));
      await res.text();
      await Promise.all(kit.pending);
      expect(res.status).toBe(200);
      expect(await kit.db.prepare('SELECT project_id, task_class FROM usage').first()).toEqual({
        project_id: projectId,
        task_class: 'chat',
      });
    });

    it.each([
      ['/api/chat', (projectId: string) => ({ ...chat('hi'), projectId })],
      ['/api/chat', (projectId: string) => ({ ...chat('hi'), chatMode: 'build', projectId })],
      [
        '/api/llmcall',
        (projectId: string) => ({ message: 'hi', model: 'corp-small', provider: { name: 'OpenAILike' }, projectId }),
      ],
      [
        '/api/enhancer',
        (projectId: string) => ({ message: 'hi', model: 'corp-small', provider: { name: 'OpenAILike' }, projectId }),
      ],
    ])("a non-member's projectId on %s → 404, no model call, no usage row", async (path, body) => {
      const res = await post(path, body(await projectOf('someone-else')), asRole('business'));
      expect(res.status).toBe(404);
      await Promise.all(kit.pending);

      for (const p of [openAILike, anthropic, openAI]) {
        expect(p.spy).not.toHaveBeenCalled();
      }

      expect(await kit.db.prepare('SELECT COUNT(*) AS n FROM usage').first()).toEqual({ n: 0 });
    });

    it('a build chat needs the workspace lease: a viewer → 403, no model call', async () => {
      const projectId = await projectOf('someone-else');
      await setMember(kit.db, projectId, await userIdOf(kit.db, 'biz1'), 'viewer', 'x');

      const res = await post('/api/chat', { ...chat('hi'), chatMode: 'build', projectId }, asRole('business'));
      expect(res.status).toBe(403);
      expect(openAILike.spy).not.toHaveBeenCalled();
    });
  });

  describe('S6a: interview mode and the requirements block', () => {
    beforeEach(() => seedOrgLlm(kit.db));

    const doc = {
      version: 1,
      summary: 'Gudang',
      users: [],
      items: [
        {
          id: 'K-1',
          title: 'Catat stok',
          story: 's',
          acceptance: [],
          priority: 'wajib',
          status: 'disepakati',
          origin: 'wawancara',
        },
      ],
      data: [],
      screens: [],
      outOfScope: [],
      openQuestions: [],
    };

    const sent = async (body: unknown) => {
      const res = await post('/api/chat', body, asRole('developer'));
      await res.text();
      await Promise.all(kit.pending);

      const call = openAILike.model.doStreamCalls[0];

      return {
        res,
        tools: (call?.tools ?? []).map((t) => t.name),
        system: JSON.stringify(call?.prompt.find((m) => m.role === 'system')?.content ?? ''),
      };
    };

    it('an interview chat needs the workspace lease, like build: a viewer -> 403, no model call', async () => {
      const projectId = (await createProject(kit.db, { name: 'G', ownerId: await userIdOf(kit.db, 'someone-else') }))
        .id;
      await setMember(kit.db, projectId, await userIdOf(kit.db, 'biz1'), 'viewer', 'x');

      const res = await post('/api/chat', { ...chat('hi'), chatMode: 'interview', projectId }, asRole('business'));
      expect(res.status).toBe(403);
      expect(openAILike.spy).not.toHaveBeenCalled();
    });

    it('interview: the model gets exactly the requirements_update tool', async () => {
      const { res, tools } = await sent({ ...chat('hi'), chatMode: 'interview' });
      expect(res.status).toBe(200);
      expect(tools).toEqual(['requirements_update']);
    });

    it('interview: the system prompt carries no web research instructions', async () => {
      const interview = await sent({ ...chat('hi'), chatMode: 'interview' });
      expect(interview.system).toContain('requirements interviewer');
      expect(interview.system).not.toContain('web_research_tools');

      openAILike.model.doStreamCalls.length = 0;

      expect((await sent({ ...chat('hi'), chatMode: 'build' })).system).toContain('web_research_tools');
    });

    it('a request without chatMode is discuss: a viewer may send it, and it carries no requirements block', async () => {
      const projectId = (await createProject(kit.db, { name: 'G', ownerId: await userIdOf(kit.db, 'someone-else') }))
        .id;
      await setMember(kit.db, projectId, await userIdOf(kit.db, 'biz1'), 'viewer', 'x');

      const { chatMode: _discuss, ...noMode } = chat('hi');
      const res = await post('/api/chat', { ...noMode, projectId }, asRole('business'));
      await res.text();
      await Promise.all(kit.pending);
      expect(res.status).toBe(200);

      openAILike.model.doStreamCalls.length = 0;

      const { system } = await sent({ ...noMode, projectContext: { requirements: doc } });
      expect(system).not.toContain('<project_requirements>');
    });

    it('build with projectContext.requirements carries the block; discuss does not', async () => {
      const build = await sent({ ...chat('hi'), chatMode: 'build', projectContext: { requirements: doc } });
      expect(build.system).toContain('<project_requirements>');
      expect(build.system).toContain('Catat stok');

      openAILike.model.doStreamCalls.length = 0;

      const discuss = await sent({ ...chat('hi'), projectContext: { requirements: doc } });
      expect(discuss.system).not.toContain('<project_requirements>');
    });
  });

  it('byok (no policy row): the requested model and the account key are used as before', async () => {
    const mk = (await loadMasterKey({ cloudflare: { env: { SECRETS_ENCRYPTION_KEY: TEST_MASTER_KEY } } }))!;
    await putSecret(kit.db, mk, await userIdOf(kit.db, 'dev1'), 'OpenAI', USER_KEY);

    const openAIStatic = PROVIDER_LIST.find((p) => p.name === 'OpenAI')!.staticModels[0].name;

    const res = await post(
      '/api/llmcall',
      { message: 'hi', model: openAIStatic, provider: { name: 'OpenAI' }, streamOutput: true },
      asRole('developer'),
    );
    await res.text();
    await Promise.all(kit.pending);

    expect(openAI.spy.mock.calls[0][0]).toMatchObject({ model: openAIStatic, apiKeys: { OpenAI: USER_KEY } });
    expect(await kit.db.prepare('SELECT task_class, key_source, model FROM usage').first()).toEqual({
      task_class: 'utility',
      key_source: 'user',
      model: openAIStatic,
    });
  });
});
