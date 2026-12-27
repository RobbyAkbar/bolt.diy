import { describe, expect, it } from 'vitest';
import { providerTakesApiKey } from './settings';

describe('providerTakesApiKey', () => {
  it('is true for cloud providers and for a local provider that reads a key', () => {
    expect(providerTakesApiKey('OpenAI')).toBe(true);
    expect(providerTakesApiKey('OpenAILike')).toBe(true);
  });

  it('is false for local providers without a key', () => {
    expect(providerTakesApiKey('Ollama')).toBe(false);
    expect(providerTakesApiKey('LMStudio')).toBe(false);
  });
});
