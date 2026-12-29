import { act, cleanup, render } from '@testing-library/react';
import type { ChatTransport, UIMessage } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatImpl } from './Chat.client';
import { currentProject, type OpenProject } from '~/lib/stores/project';

const mocks = vi.hoisted(() => ({
  baseChatProps: undefined as Record<string, any> | undefined,
  sendMessage: vi.fn(),
  transport: undefined as ChatTransport<UIMessage> | undefined,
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
  useChat: ({ transport }: { transport: ChatTransport<UIMessage> }) => {
    mocks.transport = transport;

    return {
      messages: [],
      status: 'ready',
      stop: vi.fn(),
      sendMessage: mocks.sendMessage,
      setMessages: vi.fn(),
      error: undefined,
      addToolOutput: vi.fn(),
    };
  },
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

  it('gives the typed text back after a stop, but keeps what was typed meanwhile', async () => {
    mocks.templateGate.mockResolvedValue('stop');
    renderChat();

    const type = (value: string) => act(() => mocks.baseChatProps!.handleInputChange({ target: { value } }));

    // As BaseChat does with speech recognition: it clears the input without waiting for the send.
    const sendThen = async (value: string) => {
      const sent = mocks.baseChatProps!.sendMessage({});
      type(value);
      await act(async () => {
        await sent;
      });
    };

    type('buat aplikasi');
    await sendThen('');
    expect(mocks.baseChatProps!.input).toBe('buat aplikasi');

    await sendThen('teks baru');
    expect(mocks.baseChatProps!.input).toBe('teks baru');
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

  it('the request carries the project open at send time, or none', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    // As the real useChat does: the request goes out before the chat renders again.
    mocks.sendMessage.mockImplementation((message: UIMessage) =>
      mocks
        .transport!.sendMessages({
          trigger: 'submit-message',
          chatId: 'c1',
          messageId: undefined,
          messages: [message],
          abortSignal: undefined,
        })
        .catch(() => undefined),
    );

    const sentBody = async () => {
      fetchMock.mockClear();
      await act(async () => {
        await mocks.baseChatProps!.sendMessage({}, 'buat aplikasi');
      });

      const calls = fetchMock.mock.calls.filter(([url]) => url === '/api/chat');
      expect(calls).toHaveLength(1);

      return JSON.parse(calls[0][1]!.body as string);
    };

    try {
      mocks.selectStarterTemplate.mockResolvedValue({ template: 'blank', title: '' });
      renderChat();
      expect(await sentBody()).not.toHaveProperty('projectId');
      cleanup();

      mocks.templateGate.mockImplementation(async () => {
        currentProject.set(project);
        return 'proceed';
      });
      renderChat();
      expect(await sentBody()).toMatchObject({ projectId: 'p1' });
    } finally {
      mocks.sendMessage.mockReset();
      vi.unstubAllGlobals();
    }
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
