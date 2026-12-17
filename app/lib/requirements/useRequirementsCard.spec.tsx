import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMode } from '~/lib/common/chat-mode';

const mocks = vi.hoisted(() => ({ agree: vi.fn(async () => true), toastError: vi.fn() }));

vi.mock('react-toastify', () => ({ toast: { error: mocks.toastError } }));
vi.mock('~/lib/requirements/client', async () => {
  const { atom } = await import('nanostores');

  return {
    agreeRequirements: mocks.agree,
    requirementsCardActions: atom<{ build: () => Promise<boolean>; revise: () => void } | null>(null),
  };
});

const { requirementsCardActions } = await import('~/lib/requirements/client');
const { useRequirementsCard } = await import('./useRequirementsCard');

type Props = { chatMode: ChatMode; isLoading: boolean };

function setup(initial: Props) {
  const startBuild = vi.fn();
  const send = vi.fn();
  const textarea = document.createElement('textarea');
  document.body.appendChild(textarea);

  const hook = renderHook(
    (props: Props) => useRequirementsCard({ ...props, textareaRef: { current: textarea }, startBuild, send }),
    {
      initialProps: initial,
    },
  );

  return { ...hook, startBuild, send, textarea };
}

describe('useRequirementsCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.agree.mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });

  it('sends the build message once, only after build mode has rendered and nothing is streaming', async () => {
    const { rerender, startBuild, send } = setup({ chatMode: 'interview', isLoading: true });

    let started: boolean | undefined;
    await act(async () => {
      started = await requirementsCardActions.get()!.build();
    });

    expect(started).toBe(true);
    expect(startBuild).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();

    rerender({ chatMode: 'build', isLoading: true });
    expect(send).not.toHaveBeenCalled();

    rerender({ chatMode: 'build', isLoading: false });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('Bangun aplikasi sesuai kebutuhan yang disepakati.');

    rerender({ chatMode: 'build', isLoading: true });
    rerender({ chatMode: 'build', isLoading: false });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a failed agree (broken file) toasts, resolves false and never switches mode or sends', async () => {
    mocks.agree.mockResolvedValue(false);

    const { rerender, startBuild, send } = setup({ chatMode: 'interview', isLoading: false });

    let started: boolean | undefined;
    await act(async () => {
      started = await requirementsCardActions.get()!.build();
    });

    expect(started).toBe(false);
    expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining('.rakit/requirements.json'));
    expect(startBuild).not.toHaveBeenCalled();

    rerender({ chatMode: 'build', isLoading: false });
    expect(send).not.toHaveBeenCalled();
  });

  it('a write error toasts its message and resolves false', async () => {
    mocks.agree.mockRejectedValue(new Error('disk full'));
    setup({ chatMode: 'interview', isLoading: false });

    await expect(requirementsCardActions.get()!.build()).resolves.toBe(false);
    expect(mocks.toastError).toHaveBeenCalledWith('disk full');
  });

  it('revise focuses the textarea; unmounting unregisters the actions', () => {
    const { unmount, textarea } = setup({ chatMode: 'interview', isLoading: false });

    requirementsCardActions.get()!.revise();
    expect(document.activeElement).toBe(textarea);

    unmount();
    expect(requirementsCardActions.get()).toBeNull();
  });
});
