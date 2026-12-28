import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMode } from '~/lib/common/chat-mode';

const mocks = vi.hoisted(() => ({
  sendBlock: vi.fn((_mode: string): string | null => null),
}));

vi.mock('~/lib/stores/project', () => ({ sendBlock: mocks.sendBlock }));

const { agentTaskRunner, chatTier } = await import('./client');
const { useAgentTasks } = await import('./useAgentTasks');

type Props = { chatMode: ChatMode; isLoading: boolean; composerEmpty?: boolean; tier?: 'A' | 'B' | 'C' };

function setup(initial: Props) {
  const setModes = vi.fn();
  const send = vi.fn();

  const hook = renderHook(
    (props: Props) => useAgentTasks({ composerEmpty: true, tier: 'B', ...props, setModes, send }),
    {
      initialProps: initial,
    },
  );

  const run = (text: string) => {
    let result;
    act(() => {
      result = agentTaskRunner.get()!(text);
    });

    return result;
  };

  return { ...hook, setModes, send, run };
}

describe('useAgentTasks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sendBlock.mockReturnValue(null);
  });

  afterEach(cleanup);

  it('switches to build and sends the task once, after build mode has rendered', () => {
    const { rerender, setModes, send, run } = setup({ chatMode: 'discuss', isLoading: false });

    expect(run('perbaiki')).toEqual({ sent: true });
    expect(mocks.sendBlock).toHaveBeenCalledWith('build');
    expect(setModes).toHaveBeenCalledWith('build', true);
    expect(send).not.toHaveBeenCalled();

    rerender({ chatMode: 'build', isLoading: false });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('perbaiki');

    rerender({ chatMode: 'build', isLoading: true });
    rerender({ chatMode: 'build', isLoading: false });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends at once when the chat is already in build mode', () => {
    const { send, run } = setup({ chatMode: 'build', isLoading: false });

    run('perbaiki');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('keeps the first task and answers busy to a second one while it is held', () => {
    const { rerender, send, run } = setup({ chatMode: 'discuss', isLoading: false });

    run('satu');
    expect(run('dua')).toEqual({ sent: false, reason: 'busy' });

    rerender({ chatMode: 'build', isLoading: false });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('satu');
  });

  it('refuses while the chat is loading and never sends that task later', () => {
    const { rerender, setModes, send, run } = setup({ chatMode: 'discuss', isLoading: true });

    expect(run('x')).toEqual({ sent: false, reason: 'busy' });
    rerender({ chatMode: 'build', isLoading: false });
    expect(setModes).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a blocked send with the block key and never sends that task later', () => {
    mocks.sendBlock.mockReturnValue('project.readonly.send');

    const { rerender, setModes, send, run } = setup({ chatMode: 'discuss', isLoading: false });

    expect(run('x')).toEqual({ sent: false, reason: 'blocked', blockKey: 'project.readonly.send' });
    rerender({ chatMode: 'build', isLoading: false });
    expect(setModes).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('drops a held task when the chat leaves build mode', () => {
    const { rerender, send, run } = setup({ chatMode: 'discuss', isLoading: false });

    run('x');
    rerender({ chatMode: 'build', isLoading: true });
    rerender({ chatMode: 'discuss', isLoading: true });
    rerender({ chatMode: 'discuss', isLoading: false });
    rerender({ chatMode: 'build', isLoading: false });

    expect(send).not.toHaveBeenCalled();
  });

  it('refuses while the composer holds a draft and never sends that task later', () => {
    const { rerender, setModes, send, run } = setup({ chatMode: 'discuss', isLoading: false, composerEmpty: false });

    expect(run('x')).toEqual({ sent: false, reason: 'draft' });
    rerender({ chatMode: 'build', isLoading: false, composerEmpty: true });
    expect(setModes).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('follows a change of tier', () => {
    const { rerender } = setup({ chatMode: 'build', isLoading: false });

    rerender({ chatMode: 'build', isLoading: false, tier: 'C' });
    expect(chatTier.get()).toBe('C');
  });

  it('publishes the tier and clears both atoms on unmount', () => {
    const { unmount } = setup({ chatMode: 'build', isLoading: false });

    expect(chatTier.get()).toBe('B');

    unmount();
    expect(agentTaskRunner.get()).toBeNull();
    expect(chatTier.get()).toBeNull();
  });
});
