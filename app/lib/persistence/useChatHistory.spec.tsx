import { act, renderHook, waitFor } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getCachedSnapshot, invalidateChatCache } from './chatCache';
import { getGitArchive, isServerHistory, setGitArchive } from './db';
import { getMessageText } from './messageMigration';
import { captureGitArchive, fillBinaryContents, gitStateHash } from './projectArchive';
import type { FileMap } from '~/lib/stores/files';

const { resetWorkbench, waitForExecutionQueue, setMessages, setSnapshot, mkdir, writeFile, setFiles, fileListeners } =
  vi.hoisted(() => ({
    fileListeners: new Set<() => void>(),
    resetWorkbench: vi.fn(async (): Promise<void> => undefined),
    waitForExecutionQueue: vi.fn(async () => undefined),
    setMessages: vi.fn(async () => undefined),
    setSnapshot: vi.fn(async () => undefined),
    mkdir: vi.fn(async () => undefined),
    writeFile: vi.fn(async () => undefined),
    setFiles: vi.fn(),
  }));

/*
 * `~/lib/stores/workbench` and `~/lib/runtime-adapter` both read
 * `import.meta.hot.data`, which vitest does not provide. Mocking them keeps the
 * module graph loadable; the workbench is the subject under test here, so its
 * reset is asserted through the spy rather than through its internals.
 */
vi.mock('~/lib/stores/workbench', () => ({
  workbenchStore: {
    resetWorkbench,
    waitForExecutionQueue,
    files: {
      get: () => ({}),
      set: setFiles,
      listen: (cb: () => void) => {
        fileListeners.add(cb);

        return () => fileListeners.delete(cb);
      },
    },
    firstArtifact: undefined,
  },
}));

vi.mock('~/lib/runtime-adapter', () => ({
  runtime: Promise.resolve({ workdir: '/home/project', fs: { mkdir, writeFile } }),
}));

vi.mock('./db', () => ({
  openDatabase: vi.fn(async () => ({})),
  createChatWithNextId: vi.fn(async () => ({ id: '3' })),
  setMessages,
  setSnapshot,
  duplicateChat: vi.fn(async () => 'dupe'),
  createChatFromMessages: vi.fn(async () => 'imported'),
  getMessagesByIdRaw: vi.fn(async () => undefined),
  getMessagesByUrlIdRaw: vi.fn(async () => undefined),
  isServerHistory: vi.fn(() => false),
  getGitArchive: vi.fn(async () => undefined),
  setGitArchive: vi.fn(async () => undefined),
}));

const restoreGitArchive = vi.hoisted(() => vi.fn(async () => true));

vi.mock('./projectArchive', () => ({
  restoreGitArchive,
  fillBinaryContents: vi.fn(),
  gitStateHash: vi.fn(),
  captureGitArchive: vi.fn(),
}));

/*
 * Persisted chats, keyed by the route that shows them. The record's own id is
 * what identifies a chat, which is deliberately not the same as the route: a
 * chat that was just created gets a numeric id and is then routed to
 * /chat/<urlId>.
 */
const records: Record<string, { id: string; urlId: string; metadata?: { runtime?: 'remote'; runtimeKey?: string } }> = {
  'chat-a': { id: '1', urlId: 'chat-a' },
  'chat-b': { id: '2', urlId: 'chat-b' },
  'chat-r': { id: '4', urlId: 'chat-r', metadata: { runtime: 'remote', runtimeKey: 'key-r' } },
  3: { id: '3', urlId: '3' },
};

vi.mock('./chatCache', () => ({
  getCachedMessages: vi.fn(async (_db: unknown, routeId: string) => {
    const record = records[routeId];

    return {
      id: record?.id ?? routeId,
      urlId: record?.urlId ?? routeId,
      description: routeId,
      metadata: record?.metadata,
      messages: [
        { id: `${routeId}-user`, role: 'user', parts: [{ type: 'text', text: 'hi' }] },
        { id: `${routeId}-assistant`, role: 'assistant', parts: [{ type: 'text', text: 'hello' }] },
      ] as UIMessage[],
    };
  }),
  getCachedSnapshot: vi.fn(async () => undefined),
  invalidateChatCache: vi.fn(),
}));

/*
 * Wraps the real `needsFreshPage` so one test can pretend the page never needs a reload; every other test
 * gets the real behaviour (the default implementation is restored in `beforeEach`).
 */
vi.mock('~/lib/runtime-adapter/choice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('~/lib/runtime-adapter/choice')>();

  return { ...actual, needsFreshPage: vi.fn(actual.needsFreshPage) };
});

/*
 * The route the hook believes it is on. `searchParams` is memoised per search
 * string so the effect's dependency behaves the way it does under the router.
 */
let routeId: string | undefined = 'chat-a';
let routeSearch = '';

const searchParamsCache = new Map<string, URLSearchParams>();

/*
 * `navigate` is an effect dependency, so it has to keep its identity across
 * renders the way the router's does.
 */
const navigate = vi.fn((to: string, options?: { replace?: boolean }) => {
  if (options?.replace) {
    window.history.replaceState(window.history.state, '', to);
  }
});

const setSearchParams = vi.fn();

vi.mock('react-router', () => ({
  useNavigate: () => navigate,
  useLoaderData: () => undefined,
  useParams: () => ({ id: routeId }),
  useSearchParams: () => {
    let params = searchParamsCache.get(routeSearch);

    if (!params) {
      params = new URLSearchParams(routeSearch);
      searchParamsCache.set(routeSearch, params);
    }

    return [params, setSearchParams];
  },
}));

async function importHook() {
  return (await import('./useChatHistory')).useChatHistory;
}

describe('useChatHistory chat switching', () => {
  beforeEach(async () => {
    const choice = await vi.importActual<typeof import('~/lib/runtime-adapter/choice')>('~/lib/runtime-adapter/choice');
    vi.mocked((await import('~/lib/runtime-adapter/choice')).needsFreshPage).mockImplementation(choice.needsFreshPage);
    resetWorkbench.mockClear();
    waitForExecutionQueue.mockClear();
    setMessages.mockClear();
    setSnapshot.mockClear();
    mkdir.mockClear();
    writeFile.mockClear();
    setFiles.mockClear();
    vi.mocked(getCachedSnapshot).mockClear();
    navigate.mockClear();
    routeId = 'chat-a';
    routeSearch = '';
    searchParamsCache.clear();
    window.history.replaceState(window.history.state, '', '/');

    /*
     * `openDatabase` bails out when there is no indexedDB, which would send the
     * hook down its "persistence unavailable" path instead of loading a chat.
     */
    vi.stubGlobal('indexedDB', {
      open: () => {
        const request: Record<string, unknown> = {};

        queueMicrotask(() => {
          request.result = {};
          (request.onsuccess as (event: unknown) => void)?.({ target: request });
        });

        return request;
      },
    });
  });

  it('should reset the workbench and the container when another chat is opened', async () => {
    const useChatHistory = await importHook();
    const { rerender, result } = renderHook(() => useChatHistory());

    await waitFor(() => expect(resetWorkbench).toHaveBeenCalledTimes(1));

    routeId = 'chat-b';
    rerender();

    await waitFor(() => expect(resetWorkbench).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.chatChanged).toBe(true));
  });

  it('loads a snapshot by the persisted chat ID when the route uses a URL ID', async () => {
    const useChatHistory = await importHook();

    renderHook(() => useChatHistory());

    await waitFor(() => expect(getCachedSnapshot).toHaveBeenCalledWith({}, '1'));
  });

  it('publishes the project metadata before restoring files (the Remote sandbox key comes from it)', async () => {
    const files = { '/home/project/a.txt': { type: 'file' as const, content: 'x', isBinary: false } };
    vi.mocked(getCachedSnapshot).mockResolvedValueOnce({ chatIndex: 'chat-r-assistant', files });
    routeId = 'chat-r';

    const useChatHistory = await importHook();
    const { chatMetadata } = await import('./useChatHistory');
    const keysSeenByWrites: (string | undefined)[] = [];
    writeFile.mockImplementationOnce(async () => {
      keysSeenByWrites.push(chatMetadata.get()?.runtimeKey);
    });

    const { result } = renderHook(() => useChatHistory());
    await waitFor(() => expect(result.current.ready).toBe(true));

    expect(keysSeenByWrites).toEqual(['key-r']);
  });

  it('restores snapshot files and detects install and startup commands once per chat opening', async () => {
    const manifest = JSON.stringify({ scripts: { dev: 'vite' } });

    const files = {
      '/home/project/package.json': { type: 'file' as const, content: manifest, isBinary: false },
      '/home/project/assets/icon.bin': { type: 'file' as const, content: 'AAE=', isBinary: true },
    };

    // The file watcher records binary files without their bytes; restoring one must not write an empty file.
    const emptyBinary = { '/home/project/bin/App.dll': { type: 'file' as const, content: '', isBinary: true } };
    const snapshot = { chatIndex: 'chat-a-assistant', files: { ...files, ...emptyBinary } };
    vi.mocked(getCachedSnapshot).mockResolvedValueOnce(snapshot).mockResolvedValueOnce(snapshot);

    const useChatHistory = await importHook();
    const { result, rerender } = renderHook(() => useChatHistory());
    await waitFor(() => expect(result.current.ready).toBe(true));

    expect(mkdir).toHaveBeenCalledWith('assets', { recursive: true });
    expect(writeFile).toHaveBeenCalledWith('package.json', manifest, { encoding: 'utf8' });
    expect(writeFile).toHaveBeenCalledWith('assets/icon.bin', new Uint8Array([0, 1]));
    expect(writeFile).not.toHaveBeenCalledWith('bin/App.dll', expect.anything());
    expect(mkdir).not.toHaveBeenCalledWith('bin', expect.anything());
    expect(setFiles).toHaveBeenCalledWith(files);
    expect(result.current.restoredProject).toMatchObject({
      setupCommand: 'npm install --no-audit --no-fund',
      startCommand: 'npm run dev',
    });
    expect(getMessageText(result.current.initialMessages[1])).toBe('RakIT restored this chat from a snapshot.');

    routeSearch = 'prompt=hello';
    rerender();
    await waitFor(() => expect(result.current.restoredProject).toBeUndefined());
    expect(writeFile).toHaveBeenCalledTimes(2);
  });

  it('does not auto-start a Remote project that has .rakit/run.json', async () => {
    const files = {
      '/home/project/package.json': {
        type: 'file' as const,
        content: JSON.stringify({ scripts: { dev: 'vite' } }),
        isBinary: false,
      },
      '/home/project/.rakit/run.json': { type: 'file' as const, content: '{}', isBinary: false },
    };
    vi.mocked(getCachedSnapshot).mockResolvedValueOnce({ chatIndex: 'chat-r-assistant', files });
    routeId = 'chat-r';

    const useChatHistory = await importHook();
    const { result } = renderHook(() => useChatHistory());
    await waitFor(() => expect(result.current.ready).toBe(true));

    expect(result.current.restoredProject).toBeUndefined();
  });

  it('still auto-starts a WebContainer project that has .rakit/run.json', async () => {
    const files = {
      '/home/project/package.json': {
        type: 'file' as const,
        content: JSON.stringify({ scripts: { dev: 'vite' } }),
        isBinary: false,
      },
      '/home/project/.rakit/run.json': { type: 'file' as const, content: '{}', isBinary: false },
    };
    vi.mocked(getCachedSnapshot).mockResolvedValueOnce({ chatIndex: 'chat-a-assistant', files });

    const useChatHistory = await importHook();
    const { result } = renderHook(() => useChatHistory());
    await waitFor(() => expect(result.current.ready).toBe(true));

    expect(result.current.restoredProject).toMatchObject({ startCommand: 'npm run dev' });
  });

  it('still auto-starts a WebContainer chat with .rakit/run.json while the page runs Remote', async () => {
    const choice = await import('~/lib/runtime-adapter/choice');

    const files = {
      '/home/project/package.json': {
        type: 'file' as const,
        content: JSON.stringify({ scripts: { dev: 'vite' } }),
        isBinary: false,
      },
      '/home/project/.rakit/run.json': { type: 'file' as const, content: '{}', isBinary: false },
    };
    vi.mocked(getCachedSnapshot).mockResolvedValueOnce({ chatIndex: 'chat-a-assistant', files });
    vi.mocked(choice.needsFreshPage).mockReturnValue(false);
    choice.runtimeKind.set('remote');

    try {
      const useChatHistory = await importHook();
      const { result } = renderHook(() => useChatHistory());
      await waitFor(() => expect(result.current.ready).toBe(true));

      expect(result.current.restoredProject).toMatchObject({ startCommand: 'npm run dev' });
    } finally {
      choice.runtimeKind.set('webcontainer');
    }
  });

  it('restores the server git archive only when the snapshot itself is applied', async () => {
    const gitZip = new Uint8Array([80, 75]);
    vi.mocked(isServerHistory).mockReturnValue(true);
    vi.mocked(getGitArchive).mockResolvedValue(gitZip);

    try {
      // Snapshot cut at a message this chat does not have (e.g. a fork): no snapshot, no git.
      vi.mocked(getCachedSnapshot).mockResolvedValueOnce({ chatIndex: 'elsewhere', files: {} });

      const useChatHistory = await importHook();
      const first = renderHook(() => useChatHistory());
      await waitFor(() => expect(first.result.current.ready).toBe(true));
      expect(getGitArchive).not.toHaveBeenCalled();
      first.unmount();

      vi.mocked(getCachedSnapshot).mockResolvedValueOnce({ chatIndex: 'chat-b-assistant', files: {} });
      routeId = 'chat-b';

      renderHook(() => useChatHistory());
      await waitFor(() => expect(restoreGitArchive).toHaveBeenCalledWith(expect.anything(), '/home/project', gitZip));
      expect(getGitArchive).toHaveBeenCalledWith(expect.anything(), '2');
    } finally {
      vi.mocked(isServerHistory).mockReturnValue(false);
      vi.mocked(getGitArchive).mockReset();
      restoreGitArchive.mockClear();
    }
  });

  it('should not reset the workbench when only the query string changes', async () => {
    const useChatHistory = await importHook();
    const { rerender } = renderHook(() => useChatHistory());

    await waitFor(() => expect(resetWorkbench).toHaveBeenCalledTimes(1));

    /*
     * A `?prompt=` navigation re-runs the effect for the same chat. Wiping the
     * workbench there would delete the project the chat is still on.
     */
    routeSearch = 'prompt=make%20a%20todo%20app';
    rerender();

    await waitFor(() => expect(resetWorkbench).toHaveBeenCalledTimes(1));
  });

  it('should reset the workbench and the container when leaving a chat for a fresh one', async () => {
    const useChatHistory = await importHook();
    const { rerender, result } = renderHook(() => useChatHistory());

    await waitFor(() => expect(resetWorkbench).toHaveBeenCalledTimes(1));

    routeId = undefined;
    rerender();

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(resetWorkbench).toHaveBeenCalledTimes(2);

    /*
     * The outgoing chat's parsed output has to go with it, otherwise the next
     * chat's messages are appended to it by index.
     */
    await waitFor(() => expect(result.current.chatChanged).toBe(true));
  });

  it('keeps the cloned workdir (and its .git) when a git import opens its chat', async () => {
    const useChatHistory = await importHook();

    routeId = undefined;

    const { rerender, result } = renderHook(() => useChatHistory());
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => {
      await result.current.importChat(
        'Git Project:y',
        [],
        { gitUrl: 'https://github.com/x/y' },
        { workdirReady: true },
      );
    });

    routeId = 'imported';
    rerender();

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(resetWorkbench).not.toHaveBeenCalled();

    // The handoff is spent: switching chats afterwards empties the workbench as usual.
    routeId = 'chat-b';
    rerender();

    await waitFor(() => expect(resetWorkbench).toHaveBeenCalledTimes(1));
  });

  it('still empties the workbench for an import whose files only live in its messages', async () => {
    const useChatHistory = await importHook();

    routeId = undefined;

    const { rerender, result } = renderHook(() => useChatHistory());
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => {
      await result.current.importChat('Imported Chat', []);
    });

    routeId = 'imported';
    rerender();

    await waitFor(() => expect(resetWorkbench).toHaveBeenCalledTimes(1));
  });

  it('should not reset again while already on a fresh chat', async () => {
    const useChatHistory = await importHook();

    routeId = undefined;

    const { rerender, result } = renderHook(() => useChatHistory());

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(resetWorkbench).not.toHaveBeenCalled();

    routeSearch = 'prompt=make%20a%20todo%20app';
    rerender();

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(resetWorkbench).not.toHaveBeenCalled();
    expect(result.current.chatChanged).toBe(false);
  });

  /*
   * Persisting the first exchange of a new chat moves it to /chat/<id>, which the
   * router picks up. The live chat already owns the in-flight response, so its
   * route handoff must not reload or replace its messages.
   */
  describe('runtimes are bound to the page', () => {
    async function render() {
      const useChatHistory = await importHook();
      const choice = await import('~/lib/runtime-adapter/choice');
      const reload = vi.spyOn(choice.page, 'reload').mockImplementation(() => undefined);
      const hook = renderHook(() => useChatHistory());
      await waitFor(() => expect(hook.result.current.ready).toBe(true));

      return { ...hook, choice, reload };
    }

    it('reloads instead of emptying a Remote sandbox when another chat is opened', async () => {
      const { rerender, choice, reload } = await render();
      choice.runtimeKind.set('remote');
      resetWorkbench.mockClear();

      routeId = 'chat-b';
      rerender();

      await waitFor(() => expect(reload).toHaveBeenCalled());
      expect(resetWorkbench).not.toHaveBeenCalled();
      choice.runtimeKind.set('webcontainer');
    });

    it('reloads when leaving a Remote project for a new chat', async () => {
      const { rerender, choice, reload } = await render();
      choice.runtimeKind.set('remote');
      resetWorkbench.mockClear();

      routeId = undefined;
      rerender();

      await waitFor(() => expect(reload).toHaveBeenCalled());
      expect(resetWorkbench).not.toHaveBeenCalled();
      choice.runtimeKind.set('webcontainer');
    });

    it('reloads into the Remote runtime when a Remote project is opened from a WebContainer page', async () => {
      const { rerender, choice, reload } = await render();
      choice.remoteRuntimeAvailable.set(true);

      routeId = 'chat-r';
      rerender();

      await waitFor(() => expect(reload).toHaveBeenCalled());
      choice.remoteRuntimeAvailable.set(false);
    });

    it('stays put when the Remote runtime is unavailable (no reload loop)', async () => {
      const { rerender, choice, reload } = await render();
      choice.remoteRuntimeAvailable.set(false);

      routeId = 'chat-r';
      rerender();

      await waitFor(() => expect(resetWorkbench).toHaveBeenCalled());
      expect(reload).not.toHaveBeenCalled();
    });
  });

  it('imports starters and repositories as Remote projects when the Remote runtime is active', async () => {
    const useChatHistory = await importHook();
    const { runtimeKind } = await import('~/lib/runtime-adapter/choice');
    const { createChatFromMessages } = await import('./db');
    runtimeKind.set('remote');
    routeId = undefined;

    const { result } = renderHook(() => useChatHistory());
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => {
      await result.current.importChat('Starter', [], { gitUrl: 'https://github.com/x/y' });
    });

    expect(vi.mocked(createChatFromMessages).mock.calls.at(-1)?.[3]).toEqual({
      gitUrl: 'https://github.com/x/y',
      runtime: 'remote',
      runtimeKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    runtimeKind.set('webcontainer');
  });

  it('stores a new chat as a Remote project when the Remote runtime is active', async () => {
    const useChatHistory = await importHook();
    const { runtimeKind } = await import('~/lib/runtime-adapter/choice');
    const { createChatWithNextId } = await import('./db');
    runtimeKind.set('remote');
    routeId = undefined;

    const { result } = renderHook(() => useChatHistory());
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.storeMessageHistory([
        { id: 'new-1', role: 'assistant', content: 'built', parts: [{ type: 'text', text: 'built' }] } as any,
      ]);
    });

    expect(vi.mocked(createChatWithNextId).mock.calls.at(-1)?.[4]).toMatchObject({
      runtime: 'remote',
      runtimeKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    runtimeKind.set('webcontainer');
  });

  it('uploads binary bytes with the server snapshot and .git only when its state changed', async () => {
    const filled = { '/home/project/a.png': { type: 'file' as const, content: 'AAE=', isBinary: true } };
    vi.mocked(isServerHistory).mockReturnValue(true);
    vi.mocked(fillBinaryContents).mockResolvedValue({ files: filled, skipped: [] });
    vi.mocked(gitStateHash).mockResolvedValue('h1');
    vi.mocked(captureGitArchive).mockResolvedValue({ bytes: new Uint8Array([1]), hash: 'h1' });

    try {
      routeId = undefined;

      const useChatHistory = await importHook();
      const { result } = renderHook(() => useChatHistory());
      await waitFor(() => expect(result.current.ready).toBe(true));

      const save = (id: string) =>
        act(async () => {
          await result.current.storeMessageHistory([
            { id, role: 'assistant', content: 'built', parts: [{ type: 'text', text: 'built' }] } as any,
          ]);
        });

      await save('git-1');
      expect(setSnapshot).toHaveBeenCalledWith({}, '3', expect.objectContaining({ files: filled }));
      expect(setGitArchive).toHaveBeenCalledTimes(1);
      expect(setGitArchive).toHaveBeenCalledWith({}, '3', new Uint8Array([1]));

      await save('git-2');
      expect(setSnapshot).toHaveBeenCalledTimes(2);
      expect(setGitArchive).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(isServerHistory).mockReturnValue(false);
      vi.mocked(setGitArchive).mockClear();
    }
  });

  it('does not re-zip an unchanged .git that is over the cap', async () => {
    vi.mocked(isServerHistory).mockReturnValue(true);
    vi.mocked(fillBinaryContents).mockResolvedValue({ files: {}, skipped: [] });
    vi.mocked(gitStateHash).mockResolvedValue('big');
    vi.mocked(captureGitArchive).mockClear().mockResolvedValue({ tooLarge: true, hash: 'big' });

    try {
      routeId = undefined;

      const useChatHistory = await importHook();
      const { result } = renderHook(() => useChatHistory());
      await waitFor(() => expect(result.current.ready).toBe(true));

      const save = (id: string) =>
        act(async () => {
          await result.current.storeMessageHistory([
            { id, role: 'assistant', content: 'built', parts: [{ type: 'text', text: 'built' }] } as any,
          ]);
        });

      await save('big-1');
      await save('big-2');
      expect(captureGitArchive).toHaveBeenCalledTimes(1);
      expect(setGitArchive).not.toHaveBeenCalled();
    } finally {
      vi.mocked(isServerHistory).mockReturnValue(false);
    }
  });

  it('does not autosave the chat being left while the workbench switches to another chat', async () => {
    vi.mocked(isServerHistory).mockReturnValue(true);
    vi.mocked(fillBinaryContents).mockResolvedValue({ files: {}, skipped: [] });
    vi.mocked(gitStateHash).mockResolvedValue(null);

    try {
      const useChatHistory = await importHook();
      const { rerender, result } = renderHook(() => useChatHistory());
      await waitFor(() => expect(result.current.ready).toBe(true));
      await waitFor(() => expect(fileListeners.size).toBe(1));

      // Hold the switch inside the workbench reset, where chatId still names the old chat.
      let release!: () => void;
      resetWorkbench.mockImplementationOnce(() => new Promise<void>((resolve) => (release = resolve)));
      routeId = 'chat-b';
      rerender();
      await waitFor(() => expect(result.current.ready).toBe(false));

      setSnapshot.mockClear();
      fileListeners.forEach((cb) => cb());
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(setSnapshot).not.toHaveBeenCalled();

      release();
      await waitFor(() => expect(result.current.ready).toBe(true));
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      vi.mocked(isServerHistory).mockReturnValue(false);
    }
  });

  it('skips the snapshot upload when its content is unchanged', async () => {
    vi.mocked(isServerHistory).mockReturnValue(true);
    vi.mocked(fillBinaryContents).mockResolvedValue({ files: {}, skipped: [] });
    vi.mocked(gitStateHash).mockResolvedValue(null);

    try {
      routeId = undefined;

      const useChatHistory = await importHook();
      const { result } = renderHook(() => useChatHistory());
      await waitFor(() => expect(result.current.ready).toBe(true));

      const save = () =>
        act(async () => {
          await result.current.storeMessageHistory([
            { id: 'same', role: 'assistant', content: 'x', parts: [{ type: 'text', text: 'x' }] } as any,
          ]);
        });

      setSnapshot.mockClear();
      await save();
      await save();
      expect(setSnapshot).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(isServerHistory).mockReturnValue(false);
    }
  });

  it('should not reset when the route catches up with the chat just persisted', async () => {
    const useChatHistory = await importHook();

    routeId = undefined;

    const { rerender, result } = renderHook(() => useChatHistory());

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(resetWorkbench).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.storeMessageHistory([
        { id: 'new-1', role: 'assistant', content: 'built', parts: [{ type: 'text', text: 'built' }] } as any,
      ]);
    });

    expect(window.location.pathname).toBe('/chat/3');
    expect(navigate).toHaveBeenCalledWith('/chat/3', { replace: true });

    // The router re-renders now that it can see the new path.
    routeId = '3';
    rerender();

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(resetWorkbench).not.toHaveBeenCalled();
    expect(result.current.chatChanged).toBe(false);
    expect(result.current.initialMessages).toEqual([]);
  });

  it('does not let an extra export consumer reset the live home chat at its persisted route handoff', async () => {
    const useChatHistory = await importHook();
    routeId = undefined;

    const { rerender, result } = renderHook(() => {
      const chat = useChatHistory();
      const sidebar = useChatHistory({ loadHistory: false });

      return { chat, sidebar };
    });
    await waitFor(() => expect(result.current.chat.ready).toBe(true));

    const messages = [
      { id: 'live-home-chat', role: 'assistant', parts: [{ type: 'text', text: 'building' }] } as UIMessage,
    ];
    await act(async () => {
      await result.current.chat.storeMessageHistory(messages, true);
    });

    routeSearch = 'view=preview';
    rerender();
    await waitFor(() => expect(result.current.chat.ready).toBe(true));
    expect(resetWorkbench).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.chat.storeMessageHistory(messages, false);
    });

    routeId = '3';
    rerender();
    await waitFor(() => expect(result.current.chat.ready).toBe(true));

    expect(resetWorkbench).not.toHaveBeenCalled();
    expect(result.current.chat.chatChanged).toBe(false);
    expect(result.current.chat.initialMessages).toEqual([]);
    expect(result.current.sidebar.initialMessages).toEqual([]);
  });

  it('loads and resets a selected chat only once when an export consumer is also mounted', async () => {
    const useChatHistory = await importHook();

    const { result } = renderHook(() => {
      const chat = useChatHistory();
      useChatHistory({ loadHistory: false });

      return chat;
    });

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(resetWorkbench).toHaveBeenCalledTimes(1);
    expect(result.current.initialMessages[0].id).toBe('chat-a-user');
  });

  it('should defer the new chat route handoff until the initial response finishes', async () => {
    const useChatHistory = await importHook();
    routeId = undefined;

    const { result } = renderHook(() => useChatHistory());
    await waitFor(() => expect(result.current.ready).toBe(true));

    await act(async () => {
      await result.current.storeMessageHistory(
        [
          {
            id: 'streaming',
            role: 'assistant',
            content: 'building',
            parts: [{ type: 'text', text: 'building' }],
          } as any,
        ],
        true,
      );
    });

    expect(setSnapshot).not.toHaveBeenCalled();

    expect(navigate).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/');

    await act(async () => {
      await result.current.storeMessageHistory(
        [
          {
            id: 'complete',
            role: 'assistant',
            content: 'finished',
            parts: [{ type: 'text', text: 'finished' }],
          } as any,
        ],
        false,
      );
    });

    expect(waitForExecutionQueue).toHaveBeenCalled();
    expect(setSnapshot).toHaveBeenCalledWith({}, '3', expect.objectContaining({ chatIndex: 'complete' }));
    expect(vi.mocked(invalidateChatCache).mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      setSnapshot.mock.invocationCallOrder.at(-1)!,
    );
    expect(navigate).toHaveBeenCalledWith('/chat/3', { replace: true });
    expect(window.location.pathname).toBe('/chat/3');
  });

  it('preserves an incoming generation when the home query changes before its route handoff', async () => {
    const useChatHistory = await importHook();
    routeId = undefined;

    const { rerender, result } = renderHook(() => useChatHistory());
    await waitFor(() => expect(result.current.ready).toBe(true));

    const messages = [
      { id: 'live-response', role: 'assistant', parts: [{ type: 'text', text: 'building' }] } as UIMessage,
    ];

    await act(async () => {
      await result.current.storeMessageHistory(messages, true);
    });

    routeSearch = 'view=preview';
    window.history.replaceState(window.history.state, '', '/?view=preview');
    rerender();

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(resetWorkbench).not.toHaveBeenCalled();
    expect(result.current.chatChanged).toBe(false);
    expect(result.current.initialMessages).toEqual([]);

    await act(async () => {
      await result.current.storeMessageHistory(messages, false);
    });
    expect(navigate).toHaveBeenCalledWith('/chat/3?view=preview', { replace: true });
  });

  it('skips a stale chat reset queued behind an earlier filesystem transition', async () => {
    const useChatHistory = await importHook();

    let finishReset!: () => void;

    const resetting = new Promise<void>((resolve) => {
      finishReset = resolve;
    });
    resetWorkbench.mockImplementationOnce(() => resetting);

    const { rerender, result } = renderHook(() => useChatHistory());
    await waitFor(() => expect(resetWorkbench).toHaveBeenCalledTimes(1));

    routeId = 'chat-b';
    rerender();
    await waitFor(() => expect(getCachedSnapshot).toHaveBeenCalledWith({}, '2'));

    routeId = '3';
    rerender();
    await waitFor(() => expect(getCachedSnapshot).toHaveBeenCalledWith({}, '3'));

    await act(async () => {
      finishReset();
    });

    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(resetWorkbench).toHaveBeenCalledTimes(2);
    expect(result.current.initialMessages[0].id).toBe('3-user');
  });

  it('should drop queued saves from a chat as soon as the route changes', async () => {
    const useChatHistory = await importHook();
    const { rerender, result } = renderHook(() => useChatHistory());

    await waitFor(() => expect(result.current.ready).toBe(true));

    let releaseFirstSave: () => void = () => undefined;

    const firstSaveGate = new Promise<void>((resolve) => {
      releaseFirstSave = resolve;
    });
    setMessages.mockImplementationOnce(async () => {
      await firstSaveGate;
      return undefined;
    });

    const firstSave = result.current.storeMessageHistory([
      {
        id: 'chat-a-first',
        role: 'assistant',
        content: 'first',
        parts: [{ type: 'text', text: 'first' }],
      } as any,
    ]);

    await waitFor(() => expect(setMessages).toHaveBeenCalledTimes(1));

    const queuedSave = result.current.storeMessageHistory([
      {
        id: 'chat-a-queued',
        role: 'assistant',
        content: 'queued',
        parts: [{ type: 'text', text: 'queued' }],
      } as any,
    ]);

    routeId = 'chat-b';
    rerender();

    await act(async () => {
      releaseFirstSave();
      await Promise.all([firstSave, queuedSave]);
    });

    expect(setMessages).toHaveBeenCalledTimes(1);
    expect(setSnapshot).not.toHaveBeenCalled();
  });

  it('checkpoints streaming history and immediately saves the finished response', async () => {
    const useChatHistory = await importHook();
    const { result } = renderHook(() => useChatHistory());
    await waitFor(() => expect(result.current.ready).toBe(true));

    const messages = (text: string): UIMessage[] => [
      { id: 'streamed-reply', role: 'assistant', parts: [{ type: 'text', text }] },
    ];

    vi.useFakeTimers();

    try {
      await act(async () => {
        const saves: Promise<void>[] = [];

        for (let sample = 0; sample < 100; sample++) {
          saves.push(result.current.storeMessageHistory(messages(`Sample ${sample}`), true));
          await vi.advanceTimersByTimeAsync(50);
        }

        await result.current.storeMessageHistory(messages('Complete'));
        await Promise.all(saves);
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(setMessages).toHaveBeenCalledTimes(8);
      expect(setMessages).toHaveBeenLastCalledWith(
        {},
        '1',
        messages('Complete'),
        'chat-a',
        'chat-a',
        undefined,
        undefined,
      );
      expect(setSnapshot).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards a delayed checkpoint and samples from the outgoing route', async () => {
    const useChatHistory = await importHook();
    const { rerender, result } = renderHook(() => useChatHistory());
    await waitFor(() => expect(result.current.ready).toBe(true));

    const messages: UIMessage[] = [
      { id: 'reply', role: 'assistant', parts: [{ type: 'text', text: 'Partial reply' }] },
    ];

    const saveOutgoing = result.current.storeMessageHistory;

    vi.useFakeTimers();

    try {
      await act(async () => {
        await saveOutgoing(messages, true);
      });

      const delayedSave = saveOutgoing(messages, true);
      routeId = 'chat-b';
      rerender();

      await act(async () => {
        await delayedSave;
        await saveOutgoing(messages);
        await vi.advanceTimersByTimeAsync(1000);
      });

      expect(setMessages).toHaveBeenCalledTimes(1);
      expect(setSnapshot).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('should clear the previous chat switch when a fresh chat is persisted', async () => {
    const useChatHistory = await importHook();
    const { rerender, result } = renderHook(() => useChatHistory());

    await waitFor(() => expect(result.current.ready).toBe(true));

    routeId = undefined;
    rerender();
    await waitFor(() => expect(result.current.chatChanged).toBe(true));

    await act(async () => {
      await result.current.storeMessageHistory([
        {
          id: 'new-after-switch',
          role: 'assistant',
          content: 'building',
          parts: [{ type: 'text', text: 'building' }],
        } as any,
      ]);
    });

    routeId = '3';
    rerender();

    await waitFor(() => {
      expect(result.current.ready).toBe(true);
      expect(result.current.chatChanged).toBe(false);
    });
    expect(result.current.chatChanged).toBe(false);
    expect(result.current.initialMessages).toEqual([]);
  });
});

/*
 * The decision itself (planThreadOpen) stays real; only what reaches the project store and the sandbox is faked.
 * Default: a WebContainer workspace, which keeps the chats above on the path they always took.
 */
vi.mock('./projectWorkspace', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./projectWorkspace')>()),
  openThreadWorkspace: vi.fn(async () => ({ runtimeKind: 'webcontainer', fresh: false, held: false })),
  settleWorkspace: vi.fn(async () => undefined),
}));

vi.mock('./serverProjects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./serverProjects')>()),
  listThreads: vi.fn(async () => []),
}));

describe('shared project workspace', () => {
  const files = { '/home/project/a.txt': { type: 'file' as const, content: 'x', isBinary: false } };

  async function mocks() {
    const workspace = await import('./projectWorkspace');
    const cache = await import('./chatCache');
    const { currentProject } = await import('~/lib/stores/project');
    const { listThreads } = await import('./serverProjects');
    const container = (await (await import('~/lib/runtime-adapter')).runtime) as unknown as { kind?: string };

    return {
      openThreadWorkspace: vi.mocked(workspace.openThreadWorkspace),
      settleWorkspace: vi.mocked(workspace.settleWorkspace),
      getCachedMessages: vi.mocked(cache.getCachedMessages),
      listThreads: vi.mocked(listThreads),
      currentProject,
      container,
    };
  }

  async function open() {
    const useChatHistory = await importHook();
    const hook = renderHook(() => useChatHistory());
    await waitFor(() => expect(hook.result.current.ready).toBe(true));

    return hook;
  }

  beforeEach(async () => {
    const m = await mocks();
    vi.mocked(isServerHistory).mockReturnValue(true);
    m.openThreadWorkspace.mockClear();
    m.settleWorkspace.mockClear();
    m.listThreads.mockClear();
    resetWorkbench.mockClear();
    waitForExecutionQueue.mockClear();
    setSnapshot.mockClear();
    mkdir.mockClear();
    writeFile.mockClear();
    vi.mocked(getCachedSnapshot).mockClear();
    vi.mocked(invalidateChatCache).mockClear();
    routeId = 'chat-a';
    routeSearch = '';

    // Every server chat belongs to a project; its stored actions must only run when the workspace is rebuilt.
    const stored = m.getCachedMessages.getMockImplementation()!;
    m.getCachedMessages.mockImplementation(async (database, id) => {
      const chat = await stored(database, id);

      return {
        ...chat,
        projectId: 'p1',
        authorId: 'u1',
        messages: chat.messages.map((message) =>
          message.role === 'assistant'
            ? { ...message, parts: [{ type: 'text', text: '<boltAction type="file" filePath="b.txt">y</boltAction>' }] }
            : message,
        ),
      };
    });

    // Teardown (vitest runs the function beforeEach returns after each test).
    return () => {
      m.getCachedMessages.mockImplementation(stored);
      vi.mocked(isServerHistory).mockReturnValue(false);
      m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'webcontainer', fresh: false, held: false });
      m.currentProject.set(undefined);
      delete m.container.kind;
    };
  });

  /*
   * The workbench mock gains a tree listing: `volume` is what the workspace holds on disk, and the file map serves
   * whatever the listing put there (the real listing is covered in stores/files.spec.ts).
   */
  let volume: FileMap;
  let listed: FileMap;
  let loadTree: ReturnType<typeof vi.fn<() => Promise<boolean>>>;

  beforeEach(async () => {
    const { workbenchStore } = await import('~/lib/stores/workbench');
    const workbench = workbenchStore as unknown as { loadTree?: () => Promise<boolean>; files: { get: () => FileMap } };
    const get = workbench.files.get;
    volume = { ...files, '/home/project/src/app.ts': { type: 'file', content: 'app', isBinary: false } };
    listed = {};
    loadTree = vi.fn(async () => {
      listed = { ...volume };
      return true;
    });
    workbench.loadTree = loadTree;
    workbench.files.get = () => listed;
    vi.mocked(fillBinaryContents).mockImplementation(async (map) => ({ files: map, skipped: [] }));
    vi.mocked(gitStateHash).mockResolvedValue(null);

    return () => {
      delete workbench.loadTree;
      workbench.files.get = get;
    };
  });

  const saveReply = (
    result: { current: { storeMessageHistory: (messages: UIMessage[]) => Promise<void> } },
    id: string,
  ) =>
    act(async () => {
      await result.current.storeMessageHistory([
        { id, role: 'assistant', content: 'x', parts: [{ type: 'text', text: 'x' }] } as any,
      ]);
    });

  it('opens a thread on an existing volume: no reset, no snapshot download, no file writes, all messages archived', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: false, held: true });

    const { result } = await open();

    expect(m.openThreadWorkspace).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', authorId: 'u1' }));
    expect(resetWorkbench).not.toHaveBeenCalled();
    expect(getCachedSnapshot).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(result.current.archivedMessages.map((m) => m.id)).toEqual(['chat-a-user', 'chat-a-assistant']);
    expect(result.current.initialMessages.map(getMessageText).join()).not.toContain('<boltAction');
    expect(result.current.initialMessages.map((m) => m.id).at(-1)).toBe('chat-a-assistant');
    expect(getMessageText(result.current.initialMessages[1])).toBe(
      (await import('~/lib/i18n')).t('project.thread.opened'),
    );
    expect(result.current.restoredProject).toBeUndefined();
    expect(m.settleWorkspace).not.toHaveBeenCalled();
  });

  it('fresh volume and holder: the project snapshot is written once, then the sandbox is marked restored', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: true, held: true });
    vi.mocked(getCachedSnapshot).mockResolvedValueOnce({ chatIndex: 'zz', files });

    const { result } = await open();

    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(writeFile).toHaveBeenCalledWith('a.txt', 'x', { encoding: 'utf8' });
    expect(m.settleWorkspace).toHaveBeenCalledTimes(1);
    expect(writeFile.mock.invocationCallOrder[0]).toBeLessThan(m.settleWorkspace.mock.invocationCallOrder[0]);
    expect(result.current.archivedMessages.map((m) => m.id)).toEqual(['chat-a-user', 'chat-a-assistant']);
    expect(result.current.initialMessages.map(getMessageText).join()).not.toContain('<boltAction');
  });

  it('reads the project snapshot past the per-chat cache (another thread may have replaced it)', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: true, held: true });
    vi.mocked(getCachedSnapshot).mockResolvedValueOnce({ chatIndex: 'zz', files });

    await open();

    expect(getCachedSnapshot).toHaveBeenCalledTimes(1);
    expect(getCachedSnapshot).toHaveBeenCalledWith({}, '1');
    expect(invalidateChatCache).toHaveBeenCalledWith('1');
    expect(vi.mocked(invalidateChatCache).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(getCachedSnapshot).mock.invocationCallOrder[0],
    );
  });

  it('fresh volume but not the holder: nothing is written', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: true, held: false });

    const { result } = await open();

    expect(writeFile).not.toHaveBeenCalled();
    expect(mkdir).not.toHaveBeenCalled();
    expect(resetWorkbench).not.toHaveBeenCalled();
    expect(getCachedSnapshot).not.toHaveBeenCalled();
    expect(m.settleWorkspace).not.toHaveBeenCalled();
    expect(result.current.archivedMessages).toHaveLength(2);
  });

  it('a new thread in a project (/?project=<id>) restores the project snapshot for a holder on a fresh volume', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: true, held: true });
    m.listThreads.mockResolvedValueOnce([{ id: 't9' } as never]);
    vi.mocked(getCachedSnapshot).mockResolvedValueOnce({ chatIndex: 'zz', files });
    routeId = undefined;
    routeSearch = 'project=p1';

    const { result } = await open();

    expect(m.openThreadWorkspace).toHaveBeenCalledWith({ projectId: 'p1' });
    expect(m.listThreads).toHaveBeenCalledWith('p1');
    expect(invalidateChatCache).toHaveBeenCalledWith('t9');
    expect(getCachedSnapshot).toHaveBeenCalledWith({}, 't9');
    expect(writeFile).toHaveBeenCalledWith('a.txt', 'x', { encoding: 'utf8' });
    expect(m.settleWorkspace).toHaveBeenCalledTimes(1);
    expect(result.current.initialMessages).toEqual([]);
    expect(result.current.archivedMessages).toEqual([]);
  });

  it('a new thread in a project on an existing volume downloads and writes nothing', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: false, held: true });
    routeId = undefined;
    routeSearch = 'project=p1';

    await open();

    expect(m.openThreadWorkspace).toHaveBeenCalledWith({ projectId: 'p1' });
    expect(m.listThreads).not.toHaveBeenCalled();
    expect(getCachedSnapshot).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('failing to load a thread does not reset a shared remote workspace', async () => {
    const m = await mocks();
    m.container.kind = 'remote';
    m.getCachedMessages.mockRejectedValueOnce(new Error('network'));

    const { result } = await open();

    expect(resetWorkbench).not.toHaveBeenCalled();
    expect(result.current.initialMessages).toEqual([]);

    // The WebContainer is this browser's own: a failed load still empties it.
    m.container.kind = 'webcontainer';
    m.getCachedMessages.mockRejectedValueOnce(new Error('network'));
    routeId = 'chat-b';
    await open();

    expect(resetWorkbench).toHaveBeenCalledTimes(1);
  });

  it('ignores ?rewindTo for projects', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: false, held: true });
    routeSearch = '?rewindTo=chat-a-user';

    const first = await open();

    expect(first.result.current.archivedMessages.map((m) => m.id)).toEqual(['chat-a-user', 'chat-a-assistant']);
    expect(writeFile).not.toHaveBeenCalled();
    first.unmount();

    // Replayed thread (WebContainer, no snapshot yet): the rewind would have cut the transcript after the user message.
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'webcontainer', fresh: false, held: true });

    const second = await open();

    expect(second.result.current.initialMessages.map((m) => m.id)).toEqual(['chat-a-user', 'chat-a-assistant']);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('does not upload the snapshot unless this browser holds the workspace', async () => {
    const m = await mocks();
    vi.mocked(fillBinaryContents).mockResolvedValue({ files: {}, skipped: [] });
    vi.mocked(gitStateHash).mockResolvedValue(null);
    routeId = undefined;

    const { result } = await open();

    const save = (id: string) =>
      act(async () => {
        await result.current.storeMessageHistory([
          { id, role: 'assistant', content: 'x', parts: [{ type: 'text', text: 'x' }] } as any,
        ]);
      });

    m.currentProject.set({ id: 'p1', held: false } as never);
    await save('viewer-save');
    expect(setSnapshot).not.toHaveBeenCalled();
    expect(m.settleWorkspace).not.toHaveBeenCalled();

    m.currentProject.set({ id: 'p1', held: true } as never);
    await save('holder-save');
    expect(setSnapshot).toHaveBeenCalledTimes(1);
    expect(m.settleWorkspace).toHaveBeenCalledTimes(1);
  });

  it('lists an existing volume into the file map before the thread is ready, and the next save uploads all of it', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: false, held: true });
    m.currentProject.set({ id: 'p1', held: true } as never);

    let release!: () => void;
    loadTree.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          release = () => {
            listed = { ...volume };
            resolve(true);
          };
        }),
    );

    const useChatHistory = await importHook();
    const { result } = renderHook(() => useChatHistory());
    await waitFor(() => expect(loadTree).toHaveBeenCalledTimes(1));
    expect(result.current.ready).toBe(false);

    release();
    await waitFor(() => expect(result.current.ready).toBe(true));

    await saveReply(result, 'listed-save');
    expect(setSnapshot).toHaveBeenCalledTimes(1);
    expect(setSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ files: volume }),
    );
    expect(m.settleWorkspace).toHaveBeenCalledTimes(1);
  });

  it('uploads nothing and settles nothing when the workspace tree cannot be listed', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: false, held: true });
    m.currentProject.set({ id: 'p1', held: true } as never);
    loadTree.mockRejectedValueOnce(new Error('listing failed'));

    const { result } = await open();
    await saveReply(result, 'unlisted-save');

    expect(setSnapshot).not.toHaveBeenCalled();
    expect(m.settleWorkspace).not.toHaveBeenCalled();
  });

  it('a listing that skipped a vanished file leaves the workspace unknown, so nothing is uploaded', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: false, held: true });
    loadTree.mockImplementationOnce(async () => {
      listed = { ...volume };
      return false;
    });

    const { result } = await open();
    await saveReply(result, 'after-partial-listing');

    expect(loadTree).toHaveBeenCalledTimes(1);
    expect(setSnapshot).not.toHaveBeenCalled();
  });

  it('a new thread in a project on an existing volume lists the tree, so its first save uploads the whole project', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: false, held: true });
    m.currentProject.set({ id: 'p1', held: true } as never);
    routeId = undefined;
    routeSearch = 'project=p1';

    const { result } = await open();
    expect(loadTree).toHaveBeenCalledTimes(1);

    // The new thread writes one file of its own; the project's other files must still be in the snapshot.
    listed = { ...listed, '/home/project/new.ts': { type: 'file', content: 'new', isBinary: false } };
    await saveReply(result, 'new-thread-save');

    expect(setSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        files: { ...volume, '/home/project/new.ts': { type: 'file', content: 'new', isBinary: false } },
      }),
    );
  });

  it('uploads nothing when the sandbox could not say whether it is fresh', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: false, held: true, unsure: true });
    m.currentProject.set({ id: 'p1', held: true } as never);

    const { result } = await open();
    await saveReply(result, 'unsure-save');

    expect(loadTree).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
    expect(setSnapshot).not.toHaveBeenCalled();
    expect(m.settleWorkspace).not.toHaveBeenCalled();
  });

  it('keeps the thread summary in the next upload when no snapshot was downloaded', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: false, held: true });
    m.currentProject.set({ id: 'p1', held: true } as never);

    const withSummary = m.getCachedMessages.getMockImplementation()!;
    m.getCachedMessages.mockImplementation(async (database, id) => {
      const chat = await withSummary(database, id);

      return {
        ...chat,
        messages: chat.messages.map((message) =>
          message.role === 'assistant'
            ? {
                ...message,
                parts: [
                  ...message.parts,
                  { type: 'data-chatSummary', data: { chatId: message.id, summary: 'so far' } },
                ],
              }
            : message,
        ) as UIMessage[],
      };
    });

    await open();
    await waitFor(() => expect(fileListeners.size).toBeGreaterThan(0));

    // An autosave (a file changed, then the tab was hidden) re-uploads the snapshot at the last stored message.
    try {
      fileListeners.forEach((cb) => cb());
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      await waitFor(() => expect(setSnapshot).toHaveBeenCalledTimes(1));
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }

    expect(setSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        chatIndex: 'chat-a-assistant',
        files: volume,
        summary: 'so far',
      }),
    );
  });

  it('a listing that finishes after a switch does not vouch for the next thread', async () => {
    const m = await mocks();
    m.openThreadWorkspace
      .mockResolvedValueOnce({ runtimeKind: 'remote', fresh: false, held: true })
      .mockResolvedValueOnce({ runtimeKind: 'remote', fresh: false, held: true, unsure: true });
    m.currentProject.set({ id: 'p1', held: true } as never);

    let release!: () => void;
    loadTree.mockImplementationOnce(() => new Promise<boolean>((resolve) => (release = () => resolve(true))));

    const useChatHistory = await importHook();
    const { result, rerender } = renderHook(() => useChatHistory());
    await waitFor(() => expect(loadTree).toHaveBeenCalledTimes(1));

    // Thread A is still listing when the user opens thread B, whose sandbox cannot say whether it is fresh.
    routeId = 'chat-b';
    rerender();
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.archivedMessages.map((message) => message.id)).toEqual(['chat-b-user', 'chat-b-assistant']);

    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await saveReply(result, 'after-stale-listing');

    expect(loadTree).toHaveBeenCalledTimes(1);
    expect(setSnapshot).not.toHaveBeenCalled();
    expect(m.settleWorkspace).not.toHaveBeenCalled();
  });

  it('reloads on Remote before touching the sandbox when a thread of another project is opened after /?project=', async () => {
    const m = await mocks();
    const choice = await import('~/lib/runtime-adapter/choice');
    const reload = vi.spyOn(choice.page, 'reload').mockImplementation(() => undefined);
    choice.runtimeKind.set('remote');
    choice.remoteRuntimeAvailable.set(true);
    m.openThreadWorkspace.mockImplementation(async ({ projectId }) => {
      m.currentProject.set({ id: projectId, held: true } as never);
      return { runtimeKind: 'remote', fresh: false, held: true };
    });

    const inP1 = m.getCachedMessages.getMockImplementation()!;
    m.getCachedMessages.mockImplementation(async (database, id) => ({
      ...(await inP1(database, id)),
      projectId: 'p2',
      metadata: { runtime: 'remote' as const },
    }));

    routeId = undefined;
    routeSearch = 'project=p1';

    const useChatHistory = await importHook();
    const { rerender } = renderHook(() => useChatHistory());
    await waitFor(() => expect(loadTree).toHaveBeenCalledTimes(1));
    m.openThreadWorkspace.mockClear();

    // The new-thread page of P1 has opened P1's sandbox; the user now clicks a thread of P2 in the sidebar.
    routeId = 'chat-b';
    routeSearch = '';
    rerender();

    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(m.openThreadWorkspace).not.toHaveBeenCalled();
    expect(loadTree).toHaveBeenCalledTimes(1);
    expect(resetWorkbench).not.toHaveBeenCalled();

    reload.mockRestore();
    choice.runtimeKind.set('webcontainer');
    choice.remoteRuntimeAvailable.set(false);
  });

  it('reloads on Remote when the new-thread page of another project is opened after /?project=', async () => {
    const m = await mocks();
    const choice = await import('~/lib/runtime-adapter/choice');
    const reload = vi.spyOn(choice.page, 'reload').mockImplementation(() => undefined);
    choice.runtimeKind.set('remote');
    m.openThreadWorkspace.mockImplementation(async ({ projectId }) => {
      m.currentProject.set({ id: projectId, held: true } as never);
      return { runtimeKind: 'remote', fresh: false, held: true };
    });
    routeId = undefined;
    routeSearch = 'project=p1';

    const useChatHistory = await importHook();
    const { rerender } = renderHook(() => useChatHistory());
    await waitFor(() => expect(loadTree).toHaveBeenCalledTimes(1));
    m.openThreadWorkspace.mockClear();

    routeSearch = 'project=p2';
    rerender();

    await waitFor(() => expect(reload).toHaveBeenCalled());
    expect(m.openThreadWorkspace).not.toHaveBeenCalled();
    expect(loadTree).toHaveBeenCalledTimes(1);

    reload.mockRestore();
    choice.runtimeKind.set('webcontainer');
  });

  it('a chat without a project uploads again after a project thread whose workspace stayed unknown', async () => {
    const m = await mocks();
    m.openThreadWorkspace.mockResolvedValue({ runtimeKind: 'remote', fresh: false, held: true });
    loadTree.mockRejectedValueOnce(new Error('listing failed'));

    const inProject = m.getCachedMessages.getMockImplementation()!;
    m.getCachedMessages.mockImplementation(async (database, id) => {
      const chat = await inProject(database, id);

      return id === 'chat-b' ? { ...chat, projectId: undefined, authorId: undefined } : chat;
    });

    const useChatHistory = await importHook();
    const { result, rerender } = renderHook(() => useChatHistory());
    await waitFor(() => expect(result.current.ready).toBe(true));
    await saveReply(result, 'unknown-project-save');
    expect(setSnapshot).not.toHaveBeenCalled();

    routeId = 'chat-b';
    rerender();
    await waitFor(() => expect(result.current.initialMessages.map((message) => message.id)).toContain('chat-b-user'));
    await waitFor(() => expect(result.current.ready).toBe(true));
    await saveReply(result, 'personal-save');

    expect(setSnapshot).toHaveBeenCalledTimes(1);
    expect(setSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      '2',
      expect.objectContaining({ chatIndex: 'personal-save' }),
    );
  });
});
