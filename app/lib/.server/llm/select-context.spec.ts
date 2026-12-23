import { generateText } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { selectContext } from './select-context';
import { createMessage } from '~/lib/persistence/messageMigration';

vi.mock('ai', async (original) => ({ ...(await original<typeof import('ai')>()), generateText: vi.fn() }));

describe('selectContext', () => {
  it('returns no files when the model says none are needed', async () => {
    vi.mocked(generateText).mockResolvedValue({ text: '<updateContextBuffer></updateContextBuffer>' } as any);

    const files = await selectContext({
      messages: [createMessage({ role: 'user', text: 'Balas satu kata: halo' })] as any,
      files: { '/home/project/src/b.txt': { type: 'file', content: 'b', isBinary: false } },
      apiKeys: { OpenAILike: 'test' },
      providerSettings: { OpenAILike: { enabled: true, baseUrl: 'http://localhost' } },
      llm: {
        provider: 'OpenAILike',
        model: 'm',
        modelInfo: { name: 'm', label: 'm', provider: 'OpenAILike', maxTokenAllowed: 8000 },
      },
      summary: '',
    });

    expect(files).toEqual({});
  });
});
