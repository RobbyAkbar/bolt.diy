import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ error: vi.fn(), warning: vi.fn() }));
vi.mock('react-toastify', () => ({ toast }));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const gzip = async (value: unknown) =>
  new Uint8Array(
    await new Response(
      new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream('gzip')),
    ).arrayBuffer(),
  );

const gunzip = async (blob: Blob) =>
  JSON.parse(await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text());

/** Decodes a multipart request the way the server does. */
const decode = async (url: string, init: RequestInit) => {
  const form = await new Request(`http://x${url}`, init).formData();

  return { meta: JSON.parse(form.get('meta') as string), messages: await gunzip(form.get('messages') as Blob) };
};

const summary = (revision: number) => {
  const { messages: _messages, ...rest } = chat(revision);

  return rest;
};

/** Row JSON then the gzipped messages, as GET /api/history/:id and /messages answer. */
const readChat = async (revision: number, messages: unknown = chat(revision).messages, headerRevision = revision) => {
  fetchMock.mockResolvedValueOnce(json(summary(revision)));
  fetchMock.mockResolvedValueOnce(
    new Response(await gzip(messages), {
      headers: { 'Content-Type': 'application/gzip', 'X-Revision': String(headerRevision) },
    }),
  );
};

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

async function fresh() {
  vi.resetModules();

  return import('./serverHistory');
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
    await readChat(3);
    await db.getMessages(server, 'c1');

    fetchMock.mockResolvedValueOnce(json({ chat: summary(5), conflict: true }));
    await db.setMessages(server, 'c1', chat(3).messages as any, 'c1', 'd');

    const [url, init] = fetchMock.mock.calls[2];
    expect(url).toBe('/api/history/c1');
    expect(init.method).toBe('PUT');
    expect((await decode(url, init)).meta).toMatchObject({ baseRevision: 3, description: 'd' });
    expect(toast.warning).toHaveBeenCalledWith('This project was changed in another browser; this save replaced it.');

    // The next save builds on the revision the server returned.
    fetchMock.mockResolvedValueOnce(json({ chat: summary(6), conflict: false }));
    await db.setMessages(server, 'c1', chat(3).messages as any);
    expect((await decode('/api/history/c1', fetchMock.mock.calls[3][1])).meta.baseRevision).toBe(5);
  });

  it('throws and keeps the revision on 500', async () => {
    const { db, server } = await load();
    await readChat(3);
    await db.getMessages(server, 'c1');

    fetchMock.mockResolvedValueOnce(json({ error: 'boom' }, 500));
    await expect(db.setMessages(server, 'c1', [])).rejects.toThrow();

    fetchMock.mockResolvedValueOnce(json({ chat: summary(4), conflict: false }));
    await db.setMessages(server, 'c1', []);
    expect((await decode('/api/history/c1', fetchMock.mock.calls[3][1])).meta.baseRevision).toBe(3);
  });

  it("toasts 'Chat too large to save to server.' on 413", async () => {
    const { db, server } = await load();
    await readChat(3);
    await db.getMessages(server, 'c1');

    fetchMock.mockResolvedValueOnce(json({ error: 'Chat too large to save to server.' }, 413));
    await expect(db.setMessages(server, 'c1', [])).rejects.toThrow();
    expect(toast.error).toHaveBeenCalledWith('Chat too large to save to server.');
  });
});

describe('server messages blob', () => {
  const msgs = (text: string) => [{ id: 'm1', role: 'user', parts: [{ type: 'text', text }] }];

  it('updateChat with messages sends multipart whose messages part gunzips to the list', async () => {
    const { db, server } = await load();
    await readChat(3);
    await db.getMessages(server, 'c1');

    fetchMock.mockResolvedValueOnce(json({ chat: summary(4), conflict: false }));
    await db.setMessages(server, 'c1', msgs('yo') as any, 'c1', 'd');

    const [url, init] = fetchMock.mock.calls[2];
    expect(init.body).toBeInstanceOf(FormData);
    expect(init.headers).toBeUndefined();
    expect(await decode(url, init)).toEqual({ meta: { description: 'd', baseRevision: 3 }, messages: msgs('yo') });
  });

  it('updateChat without messages sends JSON', async () => {
    const s = await fresh();
    await readChat(3);
    await s.getChat('c1');

    fetchMock.mockResolvedValueOnce(json({ chat: summary(4), conflict: false }));
    await s.updateChat('c1', { description: 'new' });

    const init = fetchMock.mock.calls[2][1];
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(init.body)).toEqual({ description: 'new', baseRevision: 3 });
  });

  it('getChat fetches the row, then messages, and uses X-Revision as the base for the next save', async () => {
    const s = await fresh();
    await readChat(3, msgs('hi'), 7);

    const got = await s.getChat('c1');
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual(['/api/history/c1', '/api/history/c1/messages']);
    expect(got).toMatchObject({ id: 'c1', revision: 7, messages: msgs('hi') });

    fetchMock.mockResolvedValueOnce(json({ chat: summary(8), conflict: false }));
    await s.updateChat('c1', { messages: msgs('x') as any });
    expect((await decode('/api/history/c1', fetchMock.mock.calls[2][1])).meta.baseRevision).toBe(7);
  });

  it('getChat returns undefined for a missing row without asking for messages', async () => {
    const s = await fresh();
    fetchMock.mockResolvedValueOnce(json({ error: 'Not found' }, 404));
    expect(await s.getChat('nope')).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('non-ASCII messages round-trip byte-identical', async () => {
    const s = await fresh();
    const text = 'Halo dunia \u{1F680} \u4F60\u597D \u3053\u3093\u306B\u3061\u306F';
    fetchMock.mockResolvedValueOnce(json({ ...summary(1), id: 'n1' }));
    await s.createChat({ messages: msgs(text) as any });

    const { messages } = await decode('/api/history', fetchMock.mock.calls[0][1]);
    expect(JSON.stringify(messages)).toBe(JSON.stringify(msgs(text)));

    await readChat(1, messages);
    expect((await s.getChat('c1'))!.messages).toEqual(msgs(text));
  });

  it('getChat throws on a corrupt gzip and sends no PUT', async () => {
    const s = await fresh();
    fetchMock.mockResolvedValueOnce(json(summary(1)));
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'X-Revision': '1' } }));

    await expect(s.getChat('c1')).rejects.toThrow('Could not read this chat from the server.');
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it('getChat throws when the row exists but messages 404', async () => {
    const s = await fresh();
    fetchMock
      .mockResolvedValueOnce(json(summary(1)))
      .mockResolvedValueOnce(json({ error: 'Not found' }, 404))
      .mockResolvedValueOnce(json(summary(1)));
    await expect(s.getChat('c1')).rejects.toThrow('Could not read this chat from the server.');
  });

  it('getChat returns undefined when messages 404 because the chat was deleted meanwhile', async () => {
    const s = await fresh();
    fetchMock
      .mockResolvedValueOnce(json(summary(1)))
      .mockResolvedValueOnce(json({ error: 'Not found' }, 404))
      .mockResolvedValueOnce(json({ error: 'Not found' }, 404));
    expect(await s.getChat('c1')).toBeUndefined();
  });

  it('a dropped save warns that the latest changes were not saved; a plain conflict keeps the old text', async () => {
    const s = await fresh();
    toast.warning.mockReset();
    await readChat(3);
    await s.getChat('c1');

    fetchMock.mockResolvedValueOnce(json({ chat: summary(4), conflict: true, dropped: true }));
    await s.updateChat('c1', { description: 'd' });
    expect(toast.warning).toHaveBeenLastCalledWith(
      'This project was changed in another browser; your latest changes were not saved there.',
    );

    fetchMock.mockResolvedValueOnce(json({ chat: summary(5), conflict: true, dropped: false }));
    await s.updateChat('c1', { description: 'd' });
    expect(toast.warning).toHaveBeenLastCalledWith(
      'This project was changed in another browser; this save replaced it.',
    );
  });

  it('renaming in server mode sends no messages', async () => {
    const { db, server } = await load();
    fetchMock.mockResolvedValueOnce(json(summary(3))); // updateChat reads the row only
    fetchMock.mockResolvedValueOnce(json({ chat: summary(4), conflict: false }));
    await db.updateChatDescription(server, 'c1', 'renamed');

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [, init] = fetchMock.mock.calls[1];
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({ description: 'renamed', baseRevision: 3 });
  });

  it('copyChat with messages sends multipart with the copy in meta', async () => {
    const s = await fresh();
    fetchMock.mockResolvedValueOnce(json({ ...summary(1), urlId: 'c2' }));

    expect(await s.copyChat('c1', { description: 'fork', messages: msgs('a') as any, metadata: {} })).toBe('c2');
    expect(await decode('/api/history/c1', fetchMock.mock.calls[0][1])).toEqual({
      meta: { copy: { description: 'fork', metadata: {} } },
      messages: msgs('a'),
    });
  });
});

describe('server create', () => {
  it('retries once on 409', async () => {
    const { db, server } = await load();
    fetchMock.mockResolvedValueOnce(json({ error: 'conflict, retry' }, 409)).mockResolvedValueOnce(json(summary(1)));

    expect(await db.createChatWithNextId(server, [], 'c1')).toEqual({ id: 'c1', urlId: 'c1' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('server create with a project', () => {
  it('createChat forwards projectId in the meta part', async () => {
    const s = await fresh();
    fetchMock.mockResolvedValueOnce(json({ ...summary(1), projectId: 'p1', authorId: 'u1' }));

    const created = await s.createChat({ messages: [], projectId: 'p1' });
    const { meta } = await decode('/api/history', fetchMock.mock.calls[0][1]);

    expect(meta.projectId).toBe('p1');
    expect(created.projectId).toBe('p1');
  });

  it('createChatWithNextId in an open project creates the thread there and enters the project', async () => {
    const { db, server } = await load();
    const { currentProject } = await import('~/lib/stores/project');
    currentProject.set({ id: 'p1', held: true } as any);

    fetchMock.mockImplementation(async (url: string) =>
      url === '/api/history'
        ? json({ ...summary(1), projectId: 'p1' })
        : json({ id: 'p1', slug: 'p1', name: 'P', role: 'viewer', lease: null }),
    );

    await db.createChatWithNextId(server, [], 'c1');

    const { meta } = await decode('/api/history', fetchMock.mock.calls[0][1]);
    expect(meta.projectId).toBe('p1');
    expect(fetchMock.mock.calls.map(([u]) => u)).toContain('/api/projects/p1');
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
