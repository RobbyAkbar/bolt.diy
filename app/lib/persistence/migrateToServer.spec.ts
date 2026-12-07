import { beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(() => 't'),
  success: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock('react-toastify', () => ({ toast }));

const idb = {} as IDBDatabase;

const chats = [
  { id: 'a', urlId: 'a', description: 'A', messages: [], timestamp: 't1' },
  { id: 'b', urlId: 'b', description: 'B', messages: [], timestamp: 't2' },
];

const snap = { chatId: 'a', files: {} };
const getAll = vi.hoisted(() => vi.fn());

vi.mock('./db', () => ({
  openIndexedDb: async () => idb,
  getAll,
  getSnapshot: async (_db: unknown, id: string) => (id === 'a' ? snap : undefined),
  setSnapshot: vi.fn(async () => undefined),
}));

const server = { kind: 'server', userId: 'u1' } as const;
const store = new Map<string, string>();
const fetchMock = vi.fn();

const ok = (id: string, existed?: boolean) =>
  new Response(JSON.stringify({ id, urlId: id, revision: 1, existed }), { status: 200 });

beforeEach(async () => {
  vi.mocked((await import('./db')).setSnapshot).mockClear();
  store.clear();
  fetchMock.mockReset();
  getAll.mockReset().mockResolvedValue(chats);
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
  });
});

// Creates are multipart; the JSON fields live in the `meta` part.
const metaOf = (init: { body: FormData }) => JSON.parse(init.body.get('meta') as string);
const bodies = () => fetchMock.mock.calls.map(([, init]) => metaOf(init).importKey);

describe('migrateBrowserHistory', () => {
  it('uploads every chat with its snapshot and sets the marker', async () => {
    const { migrateBrowserHistory, MIGRATION_KEY } = await import('./migrateToServer');
    const db = await import('./db');
    fetchMock.mockImplementation(async (_u, init) => ok(metaOf(init).urlId));

    expect(await migrateBrowserHistory(server)).toEqual({ migrated: 2, failed: 0 });
    expect(bodies()).toEqual(['a:t1', 'b:t2']);
    expect(db.setSnapshot).toHaveBeenCalledWith(server, 'a', snap);
    expect(store.get(MIGRATION_KEY)).toBe('u1');
  });

  it('leaves the marker unset when one upload fails; a rerun re-sends the same importKeys', async () => {
    const { migrateBrowserHistory, MIGRATION_KEY } = await import('./migrateToServer');
    fetchMock.mockResolvedValueOnce(ok('a')).mockResolvedValueOnce(new Response('{}', { status: 413 }));

    expect(await migrateBrowserHistory(server)).toEqual({ migrated: 1, failed: 1 });
    expect(store.has(MIGRATION_KEY)).toBe(false);

    fetchMock.mockReset().mockImplementation(async (_u, init) => ok(metaOf(init).urlId));
    await migrateBrowserHistory(server);
    expect(bodies()).toEqual(['a:t1', 'b:t2']);
  });

  it("a rerun re-uploads an existing chat's snapshot only when the server has none", async () => {
    const { migrateBrowserHistory } = await import('./migrateToServer');
    const db = await import('./db');

    const run = async (serverHasSnapshot: boolean) => {
      vi.mocked(db.setSnapshot).mockClear();
      fetchMock.mockReset().mockImplementation(async (_u, init) => {
        if (!init?.method) {
          return serverHasSnapshot ? new Response('gz', { status: 200 }) : new Response('{}', { status: 404 });
        }

        return ok(metaOf(init).urlId, true);
      });

      expect(await migrateBrowserHistory(server)).toEqual({ migrated: 2, failed: 0 });
      store.clear();
    };

    await run(false);
    expect(db.setSnapshot).toHaveBeenCalledWith(server, 'a', snap);

    await run(true);
    expect(db.setSnapshot).not.toHaveBeenCalled();
  });

  it('skips when the marker belongs to another user', async () => {
    const { migrateBrowserHistory, MIGRATION_KEY } = await import('./migrateToServer');
    store.set(MIGRATION_KEY, 'other');

    expect(await migrateBrowserHistory(server)).toBe('skipped');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips when IndexedDB has no chats', async () => {
    const { migrateBrowserHistory } = await import('./migrateToServer');
    getAll.mockResolvedValue([]);

    expect(await migrateBrowserHistory(server)).toBe('skipped');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
