import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ error: vi.fn(), warning: vi.fn() }));
vi.mock('react-toastify', () => ({ toast }));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const chat = (revision: number) => ({
  id: 'c1',
  urlId: 'c1',
  description: 'd',
  messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
  timestamp: '2026-12-07T00:00:00.000Z',
  revision,
});

const fetchMock = vi.fn();

// openDatabase is memoized and serverHistory keeps module state, so every test gets fresh modules.
async function load() {
  vi.resetModules();

  const db = await import('./db');

  return { db, server: { kind: 'server', userId: 'u1' } as const };
}

beforeEach(() => {
  fetchMock.mockReset();
  toast.error.mockReset();
  toast.warning.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('openDatabase', () => {
  const open = vi.fn();

  beforeEach(() => {
    open.mockReset();

    // A request that never settles is enough to observe that IndexedDB was (or was not) opened.
    open.mockReturnValue({});
    vi.stubGlobal('indexedDB', { open });
  });

  it('returns ServerHistory when me returns a userId', async () => {
    fetchMock.mockResolvedValue(json({ userId: 'u1' }));

    const { db } = await load();

    expect(await db.openDatabase()).toEqual({ kind: 'server', userId: 'u1' });
    expect(fetchMock).toHaveBeenCalledWith('/api/history/me');
    expect(open).not.toHaveBeenCalled();
  });

  it('opens IndexedDB when userId is null', async () => {
    fetchMock.mockResolvedValue(json({ userId: null }));

    const { db } = await load();
    void db.openDatabase();
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith('boltHistory', 2));
  });

  it('returns undefined and never opens IndexedDB on 401', async () => {
    fetchMock.mockResolvedValue(json({ error: 'unauthorized' }, 401));

    const { db } = await load();

    expect(await db.openDatabase()).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('History unavailable — not signed in.');
  });

  it('returns undefined and never opens IndexedDB on a network error', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    const { db } = await load();

    expect(await db.openDatabase()).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('History unavailable — not signed in.');
  });
});

describe('server setMessages', () => {
  it('sends baseRevision from the last read and toasts on conflict', async () => {
    const { db, server } = await load();
    fetchMock.mockResolvedValueOnce(json(chat(3)));
    await db.getMessages(server, 'c1');

    fetchMock.mockResolvedValueOnce(json({ chat: chat(5), conflict: true }));
    await db.setMessages(server, 'c1', chat(3).messages as any, 'c1', 'd');

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('/api/history/c1');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toMatchObject({ baseRevision: 3, description: 'd' });
    expect(toast.warning).toHaveBeenCalledWith('This project was changed in another browser; this save replaced it.');

    // The next save builds on the revision the server returned.
    fetchMock.mockResolvedValueOnce(json({ chat: chat(6), conflict: false }));
    await db.setMessages(server, 'c1', chat(3).messages as any);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).baseRevision).toBe(5);
  });

  it('throws and keeps the revision on 500', async () => {
    const { db, server } = await load();
    fetchMock.mockResolvedValueOnce(json(chat(3)));
    await db.getMessages(server, 'c1');

    fetchMock.mockResolvedValueOnce(json({ error: 'boom' }, 500));
    await expect(db.setMessages(server, 'c1', [])).rejects.toThrow();

    fetchMock.mockResolvedValueOnce(json({ chat: chat(4), conflict: false }));
    await db.setMessages(server, 'c1', []);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).baseRevision).toBe(3);
  });

  it("toasts 'Chat too large to save to server.' on 413", async () => {
    const { db, server } = await load();
    fetchMock.mockResolvedValueOnce(json(chat(3)));
    await db.getMessages(server, 'c1');

    fetchMock.mockResolvedValueOnce(json({ error: 'Chat too large to save to server.' }, 413));
    await expect(db.setMessages(server, 'c1', [])).rejects.toThrow();
    expect(toast.error).toHaveBeenCalledWith('Chat too large to save to server.');
  });
});

describe('server create', () => {
  it('retries once on 409', async () => {
    const { db, server } = await load();
    fetchMock.mockResolvedValueOnce(json({ error: 'conflict, retry' }, 409)).mockResolvedValueOnce(json(chat(1)));

    expect(await db.createChatWithNextId(server, [], 'c1')).toEqual({ id: 'c1', urlId: 'c1' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('server snapshots', () => {
  it('setSnapshot then getSnapshot roundtrips through gzip', async () => {
    const { db, server } = await load();

    const snapshot = {
      chatIndex: 'm1',
      files: { '/home/project/a.txt': { type: 'file', content: 'x', isBinary: false } },
    };

    let stored: ArrayBuffer | undefined;

    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/api/history/c1/snapshot');

      if (init?.method === 'PUT') {
        stored = await new Response(init.body).arrayBuffer();
        return json({ ok: true });
      }

      return new Response(stored);
    });

    await db.setSnapshot(server, 'c1', snapshot as any);

    // gzip magic bytes: the body really is compressed.
    expect(Array.from(new Uint8Array(stored!).slice(0, 2))).toEqual([0x1f, 0x8b]);
    expect(await db.getSnapshot(server, 'c1')).toEqual(snapshot);
  });

  it('getSnapshot returns undefined on 404', async () => {
    const { db, server } = await load();
    fetchMock.mockResolvedValueOnce(json({ error: 'Not found' }, 404));

    expect(await db.getSnapshot(server, 'c1')).toBeUndefined();
  });
});

describe('server getAll', () => {
  it('lists summaries with empty messages', async () => {
    const { db, server } = await load();
    const { messages: _messages, ...summary } = chat(2);
    fetchMock.mockResolvedValueOnce(json([summary]));

    expect(await db.getAll(server)).toEqual([{ ...summary, messages: [] }]);
    expect(fetchMock).toHaveBeenCalledWith('/api/history', undefined);
  });
});
