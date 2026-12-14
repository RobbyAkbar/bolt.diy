import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePromptEnhancer } from './usePromptEnhancer';

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('react-toastify', () => ({ toast }));

const provider = { name: 'OpenAILike' } as any;

describe('usePromptEnhancer', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('a refused request keeps the draft and shows the server message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: true, message: 'Monthly quota reached' }, { status: 429 })),
    );

    let input = 'my draft';

    const setInput = vi.fn((value: string) => (input = value));
    const { result } = renderHook(() => usePromptEnhancer());

    await act(() => result.current.enhancePrompt('my draft', setInput, 'm', provider));
    await act(() => new Promise((resolve) => setTimeout(resolve)));

    expect(input).toBe('my draft');
    expect(toast.error).toHaveBeenCalledWith('Monthly quota reached');
    expect(result.current.enhancingPrompt).toBe(false);
  });

  it('a 200 stream still replaces the input', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('better prompt')),
    );

    let input = 'my draft';

    const setInput = vi.fn((value: string) => (input = value));
    const { result } = renderHook(() => usePromptEnhancer());

    await act(() => result.current.enhancePrompt('my draft', setInput, 'm', provider));
    await act(() => new Promise((resolve) => setTimeout(resolve)));

    expect(input).toBe('better prompt');
    expect(toast.error).not.toHaveBeenCalled();
  });
});
