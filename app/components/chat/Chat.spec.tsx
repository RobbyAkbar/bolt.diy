import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatImpl } from './Chat.client';
import { currentProject, type OpenProject } from '~/lib/stores/project';

const mocks = vi.hoisted(() => ({
  baseChatProps: undefined as Record<string, any> | undefined,
  sendMessage: vi.fn(),
  selectStarterTemplate: vi.fn(),
  getTemplates: vi.fn(),
  templateGate: vi.fn(),
}));

vi.mock('./BaseChat', () => ({
  BaseChat: (props: Record<string, any>) => {
    mocks.baseChatProps = props;
    return null;
  },
}));
vi.mock('@ai-sdk/react', () => ({
  useChat: () => ({
    messages: [],
    status: 'ready',
    stop: vi.fn(),
    sendMessage: mocks.sendMessage,
    setMessages: vi.fn(),
    error: undefined,
    addToolOutput: vi.fn(),
  }),
}));
vi.mock('framer-motion', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAnimate: () => [{ current: null }, vi.fn().mockResolvedValue(undefined)],
}));
vi.mock('react-router', () => ({ useSearchParams: () => [new URLSearchParams(), vi.fn()] }));
vi.mock('~/lib/persistence', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useChatHistory: vi.fn(),
}));
vi.mock('~/utils/selectStarterTemplate', () => ({
  selectStarterTemplate: mocks.selectStarterTemplate,
  getTemplates: mocks.getTemplates,
}));

vi.mock('~/lib/templates/gate', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  templateGate: mocks.templateGate,
}));

const project = { id: 'p1', name: 'Gudang', role: 'editor', held: true } as unknown as OpenProject;

const renderChat = () =>
  render(
    <ChatImpl
      initialMessages={[]}
      archivedMessages={[]}
      chatChanged={false}
      storeMessageHistory={vi.fn().mockResolvedValue(undefined)}
      importChat={vi.fn()}
      exportChat={vi.fn()}
    />,
  );

describe('ChatImpl first message', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.selectStarterTemplate.mockResolvedValue({ template: 'Vite React', title: 'App' });
    mocks.getTemplates.mockResolvedValue(null);
    mocks.templateGate.mockResolvedValue('proceed');
  });

  afterEach(() => {
    cleanup();
    currentProject.set(undefined);
  });

  it('does not select a starter template inside an existing project and sends a normal message', async () => {
    currentProject.set(project);
    renderChat();

    await act(async () => {
      await mocks.baseChatProps!.sendMessage({}, 'ubah judul halaman');
    });

    expect(mocks.selectStarterTemplate).not.toHaveBeenCalled();
    expect(mocks.getTemplates).not.toHaveBeenCalled();
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.sendMessage.mock.calls[0][0])).toContain('ubah judul halaman');
  });

  it('still selects a starter template on a page without a project', async () => {
    renderChat();

    await act(async () => {
      await mocks.baseChatProps!.sendMessage({}, 'buat aplikasi');
    });

    expect(mocks.selectStarterTemplate).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the template gate stops the message', async () => {
    mocks.templateGate.mockResolvedValue('stop');
    renderChat();

    await act(async () => {
      await mocks.baseChatProps!.sendMessage({}, 'buat aplikasi');
    });

    expect(mocks.templateGate.mock.calls).toEqual([['buat aplikasi']]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.selectStarterTemplate).not.toHaveBeenCalled();
  });

  it('sends the message into the project the gate has just created, without a public starter', async () => {
    mocks.templateGate.mockImplementation(async () => {
      currentProject.set(project);
      return 'proceed';
    });
    renderChat();

    await act(async () => {
      await mocks.baseChatProps!.sendMessage({}, 'buat aplikasi');
    });

    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.sendMessage.mock.calls[0][0])).toContain('buat aplikasi');
    expect(mocks.selectStarterTemplate).not.toHaveBeenCalled();
  });

  it('does not ask the template gate in discuss mode', async () => {
    renderChat();
    act(() => mocks.baseChatProps!.setChatMode('discuss'));

    await act(async () => {
      await mocks.baseChatProps!.sendMessage({}, 'apa itu cuti?');
    });

    expect(mocks.templateGate).not.toHaveBeenCalled();
  });
});
