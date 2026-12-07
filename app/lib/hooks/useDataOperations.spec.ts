import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useDataOperations } from './useDataOperations';

const toast = vi.hoisted(() =>
  Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), loading: vi.fn(), dismiss: vi.fn(), warning: vi.fn() }),
);
vi.mock('react-toastify', () => ({ toast }));
vi.mock('~/lib/hooks/useIndexedDB', () => ({ useIndexedDB: () => ({ db: null }) }));

const keys = vi.hoisted(() => ({ saveSecret: vi.fn(async () => undefined), active: true }));
vi.mock('~/lib/stores/userSettings', () => ({
  initUserSettings: async () => null,
  serverKeysActive: () => keys.active,
  saveSecret: keys.saveSecret,
}));

const server = { kind: 'server', userId: 'u1' } as const;
const messages = [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }];
const serverChat = (id: string) => ({ id, urlId: id, messages, timestamp: '2026-12-07T00:00:00.000Z', revision: 1 });

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

// A tiny fake of /api/history holding one pre-existing chat, 'old'.
let chats: Map<string, ReturnType<typeof serverChat>>;

const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  const method = init?.method ?? 'GET';
  const id = decodeURIComponent(url.split('/')[3] ?? '');

  if (url === '/api/history' && method === 'GET') {
    return json([...chats.values()].map(({ messages: _messages, ...summary }) => summary));
  }

  if (url === '/api/history' && method === 'POST') {
    const created = serverChat(`new${chats.size}`);
    chats.set(created.id, created);

    const { messages: _messages, ...summary } = created;

    return json(summary);
  }

  if (url.endsWith('/messages') && method === 'GET') {
    const stream = new Blob([JSON.stringify(messages)]).stream().pipeThrough(new CompressionStream('gzip'));

    return new Response(await new Response(stream).arrayBuffer(), { headers: { 'X-Revision': '1' } });
  }

  if (method === 'DELETE') {
    chats.delete(id);
    return json({ ok: true });
  }

  return chats.has(id) ? json({ ...chats.get(id), messages: undefined }) : json({ error: 'Not found' }, 404);
});

const importFile = {
  name: 'chats.json',
  text: async () => JSON.stringify({ chats: [{ id: '7', messages }] }),
} as unknown as File;

beforeEach(() => {
  chats = new Map([['old', serverChat('old')]]);
  fetchMock.mockClear();
  toast.error.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

describe('useDataOperations undo with server history', () => {
  it('undo-import deletes only the imported chats', async () => {
    const { result } = renderHook(() => useDataOperations({ customDb: server }));

    await act(() => result.current.handleImportChats(importFile));
    expect([...chats.keys()]).toEqual(['old', 'new1']);

    await act(() => result.current.handleUndo());

    const deletes = fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => url);
    expect(deletes).toEqual(['/api/history/new1']);
    expect([...chats.keys()]).toEqual(['old']);
  });

  it('undo-reset performs no requests and toasts', async () => {
    const { result } = renderHook(() => useDataOperations({ customDb: server }));

    await act(() => result.current.handleResetChats());
    expect(chats.size).toBe(0);
    fetchMock.mockClear();

    await act(() => result.current.handleUndo());

    expect(fetchMock).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('Undo is not available for server-stored chats.', expect.anything());
  });
});

describe('useDataOperations full settings import with keys on the account', () => {
  const file = (body: unknown) => ({ name: 's.json', text: async () => JSON.stringify(body) }) as unknown as File;

  beforeEach(() => {
    keys.saveSecret.mockClear();
    keys.active = true;
    document.cookie = 'apiKeys=; path=/; max-age=0';
  });

  it.each([
    ['v2 file', { _meta: { version: '2.0' }, providers: { apiKeys: JSON.stringify({ OpenAI: 'sk-1' }) } }],
    ['legacy file', { apiKeys: JSON.stringify({ OpenAI: 'sk-1' }) }],
  ])('%s uploads the keys and writes no cookie', async (_name, body) => {
    const { result } = renderHook(() => useDataOperations({ customDb: server }));

    await act(() => result.current.handleImportSettings(file(body)));

    expect(keys.saveSecret).toHaveBeenCalledWith('OpenAI', 'sk-1');
    expect(document.cookie).not.toContain('apiKeys');
  });

  it('without account keys the cookie is still written', async () => {
    keys.active = false;

    const { result } = renderHook(() => useDataOperations({ customDb: server }));

    await act(() =>
      result.current.handleImportSettings(
        file({ _meta: { version: '2.0' }, providers: { apiKeys: '{"OpenAI":"sk-1"}' } }),
      ),
    );

    expect(keys.saveSecret).not.toHaveBeenCalled();
    expect(document.cookie).toContain('apiKeys');
  });
});
