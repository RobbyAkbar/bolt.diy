import { APICallError, jsonSchema, simulateReadableStream, tool, toUIMessageStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildRulesPrompt } from './rules-prompt';
import { streamText } from './stream-text';
import { mockProvider } from '~/lib/.server/org/llm-test-kit';
import { LLMManager } from '~/lib/modules/llm/manager';
import { PROVIDER_LIST } from '~/utils/constants';

afterEach(() => vi.restoreAllMocks());

describe('OpenRouter tool streams', () => {
  it.each([undefined, { require_parameters: false, order: ['private-routing-preference'] }])(
    'forwards routing options and logs only safe diagnostics (%j)',
    async (routing) => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const error = new APICallError({
        message: 'Unsupported parameter: private-provider-message',
        url: 'https://provider.example/?key=private-api-key',
        requestBodyValues: { prompt: 'private-user-prompt' },
        responseBody: 'private-provider-body',
        statusCode: 400,
      });
      const model = new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({ chunks: [{ type: 'error' as const, error }] }),
        }),
      });

      const provider = PROVIDER_LIST.find((provider) => provider.name === 'OpenRouter')!;
      vi.spyOn(provider, 'getModelInstance').mockReturnValue(model);

      const result = await streamText({
        provider: 'OpenRouter',
        model: provider.staticModels[0].name,
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'private-user-prompt' }] }],
        options: {
          maxRetries: 0,
          tools: {
            project_read_file: tool({
              inputSchema: jsonSchema({ type: 'object', description: 'private-tool-schema' }),
            }),
          },
          ...(routing ? { providerOptions: { openrouter: { provider: routing } } } : {}),
        },
      });

      const chunks = await Array.fromAsync(
        toUIMessageStream({ stream: result.stream, onError: () => 'Safe streamed error' }),
      );
      expect(model.doStreamCalls[0].providerOptions?.openrouter?.provider).toEqual(routing);
      expect(chunks).toContainEqual({ type: 'error', errorText: 'Safe streamed error' });

      const logs = log.mock.calls.flat().join(' ');
      expect(logs).toContain('type=APICallError, status=400, retryable=false, reason=unsupported');
      expect(logs).not.toContain('private-');
      expect(consoleError).not.toHaveBeenCalled();
    },
  );
});

describe('pinned model', () => {
  it('a pinned modelInfo skips the provider model lookup and the first-model fallback', async () => {
    const list = vi.spyOn(LLMManager.getInstance(), 'getModelListFromProvider');
    const { spy } = mockProvider('OpenAILike');

    await streamText({
      provider: 'OpenAILike',
      model: 'corp-coder',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      modelInfo: { name: 'corp-coder', label: 'corp-coder', provider: 'OpenAILike', maxTokenAllowed: 32768 },
    });
    expect(list).not.toHaveBeenCalled();
    expect(spy.mock.calls[0][0].model).toBe('corp-coder');
  });
});

describe('context prompt and chat mode', () => {
  const run = async (extra: Record<string, unknown>) => {
    const { model } = mockProvider('OpenAILike');

    const result = await streamText({
      provider: 'OpenAILike',
      model: 'corp-coder',
      messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      modelInfo: { name: 'corp-coder', label: 'corp-coder', provider: 'OpenAILike', maxTokenAllowed: 32768 },
      ...extra,
    });
    await Array.fromAsync(toUIMessageStream({ stream: result.stream }));

    return JSON.stringify(model.doStreamCalls[0].prompt.find((m) => m.role === 'system')!.content);
  };

  it.each(['build', 'discuss', 'interview'] as const)(
    'contextPrompt reaches the system prompt in %s mode',
    async (chatMode) => {
      expect(await run({ chatMode, contextPrompt: '<company_rules>\nATURAN-UJI\n</company_rules>' })).toContain(
        'ATURAN-UJI',
      );
    },
  );

  it.each(['build', 'discuss'] as const)(
    'the project overview block reaches the %s system prompt',
    async (chatMode) => {
      const contextPrompt = buildRulesPrompt(null, { overview: 'IKHTISAR-UJI' });
      expect(await run({ chatMode, contextPrompt })).toContain('<project_overview>');
    },
  );

  it('interview mode uses the interviewer prompt, not the build prompt', async () => {
    const system = await run({ chatMode: 'interview' });
    const build = await run({ chatMode: 'build' });
    expect(system).toContain('requirements interviewer');
    expect(build).not.toContain('requirements interviewer');
    expect(system).not.toBe(build);
    expect(system).not.toContain('boltArtifact');
  });

  it('interview on the remote runtime gets no runtime block; build still does', async () => {
    const system = await run({ chatMode: 'interview', runtime: 'remote' });
    expect(system).toContain('requirements interviewer');
    expect(system).not.toContain('runtime_environment');
    expect(system).not.toContain('Linux container');
    expect(await run({ chatMode: 'build', runtime: 'remote' })).toContain('<runtime_environment>');
  });
});
