import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMode } from '~/lib/common/chat-mode';

const mocks = vi.hoisted(() => ({
  agree: vi.fn(async () => true),
  toastError: vi.fn(),
  sendBlock: vi.fn((_mode: string): string | null => null),
}));

vi.mock('react-toastify', () => ({ toast: { error: mocks.toastError } }));
vi.mock('~/lib/stores/project', () => ({ sendBlock: mocks.sendBlock }));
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
  const setModes = vi.fn();
  const send = vi.fn();
  const textarea = document.createElement('textarea');
  document.body.appendChild(textarea);

  const hook = renderHook(
    (props: Props) => useRequirementsCard({ ...props, textareaRef: { current: textarea }, setModes, send }),
    {
      initialProps: initial,
    },
  );

  return { ...hook, setModes, send, textarea };
}

describe('useRequirementsCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.agree.mockResolvedValue(true);
    mocks.sendBlock.mockReturnValue(null);
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });

  it('sends the build message once, only after build mode has rendered and nothing is streaming', async () => {
    const { rerender, setModes, send } = setup({ chatMode: 'interview', isLoading: true });

    let started: boolean | undefined;
    await act(async () => {
      started = await requirementsCardActions.get()!.build();
    });

    expect(started).toBe(true);
    expect(setModes).toHaveBeenCalledTimes(1);
    expect(setModes).toHaveBeenCalledWith('build', true);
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

    const { rerender, setModes, send } = setup({ chatMode: 'interview', isLoading: false });

    let started: boolean | undefined;
    await act(async () => {
      started = await requirementsCardActions.get()!.build();
    });

    expect(started).toBe(false);
    expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining('.rakit/requirements.json'));

    // M4: the panel cannot edit a broken file, so the copy points at the code editor.
    expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining('editor kode'));
    expect(mocks.toastError).not.toHaveBeenCalledWith(expect.stringContaining('panel'));
    expect(setModes).not.toHaveBeenCalled();

    rerender({ chatMode: 'build', isLoading: false });
    expect(send).not.toHaveBeenCalled();
  });

  it('a write error toasts its message and resolves false', async () => {
    mocks.agree.mockRejectedValue(new Error('disk full'));
    setup({ chatMode: 'interview', isLoading: false });

    await expect(requirementsCardActions.get()!.build()).resolves.toBe(false);
    expect(mocks.toastError).toHaveBeenCalledWith('disk full');
  });

  it('a build refused by the workspace lease toasts that reason, not the broken-file copy', async () => {
    mocks.agree.mockResolvedValue(false);
    mocks.sendBlock.mockReturnValue('project.readonly.send');

    const { setModes } = setup({ chatMode: 'interview', isLoading: false });

    await expect(requirementsCardActions.get()!.build()).resolves.toBe(false);
    expect(mocks.sendBlock).toHaveBeenCalledWith('build');
    expect(mocks.toastError).toHaveBeenCalledWith('Workspace hanya-baca. Mulai mengedit dulu untuk membangun.');
    expect(setModes).not.toHaveBeenCalled();
  });

  it('a build request is dropped when the chat leaves build mode before it was sent', async () => {
    const { rerender, send } = setup({ chatMode: 'interview', isLoading: true });

    await act(async () => {
      await requirementsCardActions.get()!.build();
    });
    rerender({ chatMode: 'build', isLoading: true });
    rerender({ chatMode: 'discuss', isLoading: true });
    rerender({ chatMode: 'discuss', isLoading: false });
    rerender({ chatMode: 'build', isLoading: false });

    expect(send).not.toHaveBeenCalled();
  });

  it('revise switches to interview with the agent off, focuses the textarea; unmounting unregisters the actions', () => {
    const { unmount, textarea, setModes } = setup({ chatMode: 'build', isLoading: false });

    requirementsCardActions.get()!.revise();
    expect(setModes).toHaveBeenCalledWith('interview', false);
    expect(document.activeElement).toBe(textarea);

    unmount();
    expect(requirementsCardActions.get()).toBeNull();
  });
});
