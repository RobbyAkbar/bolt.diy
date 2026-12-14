import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NEXT_RUNTIME_KEY, remoteRuntimeMissing, resolveRuntimeKind, runtimeBlocked, setRuntimeChoice } from './choice';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));

  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    data,
  } as unknown as Storage & { data: Map<string, string> };
}

// The default remoteOnly reads the session; a failing fetch in tests must not mean "session unknown".
vi.mock('~/lib/stores/session', () => ({
  loadSession: vi.fn(async () => null),
  sessionLoadFailed: { get: () => false },
}));

const available = async () => true;

describe('resolveRuntimeKind', () => {
  it("uses an existing chat's own metadata", async () => {
    const readChatRuntime = vi.fn(async () => 'remote' as const);

    expect(
      await resolveRuntimeKind({ pathname: '/chat/12', storage: memoryStorage(), readChatRuntime, available }),
    ).toBe('remote');
    expect(readChatRuntime).toHaveBeenCalledWith('12');
  });

  it('keeps an existing chat on WebContainer unless its metadata says otherwise', async () => {
    const storage = memoryStorage({ [NEXT_RUNTIME_KEY]: 'remote' });

    expect(
      await resolveRuntimeKind({ pathname: '/chat/12', storage, readChatRuntime: async () => undefined, available }),
    ).toBe('webcontainer');
  });

  it('uses the remembered choice for new chats', async () => {
    const storage = memoryStorage({ [NEXT_RUNTIME_KEY]: 'remote' });

    expect(
      await resolveRuntimeKind({ pathname: '/', storage, readChatRuntime: async () => undefined, available }),
    ).toBe('remote');
    expect(
      await resolveRuntimeKind({
        pathname: '/',
        storage: memoryStorage(),
        readChatRuntime: async () => undefined,
        available,
      }),
    ).toBe('webcontainer');
  });

  it('falls back to WebContainer when the runtime service is unreachable', async () => {
    const storage = memoryStorage({ [NEXT_RUNTIME_KEY]: 'remote' });

    expect(
      await resolveRuntimeKind({
        pathname: '/',
        storage,
        readChatRuntime: async () => undefined,
        available: async () => false,
      }),
    ).toBe('webcontainer');

    // The user must see that their Remote project is not running remotely right now.
    expect(remoteRuntimeMissing.get()).toBe(true);

    await resolveRuntimeKind({
      pathname: '/',
      storage: memoryStorage(),
      readChatRuntime: async () => undefined,
      available,
    });
    expect(remoteRuntimeMissing.get()).toBe(false);
  });
});

describe('setRuntimeChoice', () => {
  it('stores the choice on an existing chat', async () => {
    const writeChatRuntime = vi.fn(async () => undefined);
    const storage = memoryStorage();
    await setRuntimeChoice('remote', { chatUrlId: '12', storage, writeChatRuntime });

    expect(writeChatRuntime).toHaveBeenCalledWith('12', 'remote');
    expect(storage.data.size).toBe(0);
  });

  it('remembers the choice for the next new chat', async () => {
    const storage = memoryStorage();
    await setRuntimeChoice('remote', { storage, writeChatRuntime: vi.fn() });

    expect(storage.data.get(NEXT_RUNTIME_KEY)).toBe('remote');
  });
});

describe('new projects inherit the page runtime', () => {
  it('marks new projects Remote with a fresh sandbox key only on a Remote page', async () => {
    const { runtimeKind, withActiveRuntime } = await import('./choice');

    runtimeKind.set('webcontainer');
    expect(withActiveRuntime({ gitUrl: 'g' })).toEqual({ gitUrl: 'g' });

    runtimeKind.set('remote');
    expect(withActiveRuntime(undefined)).toEqual({
      runtime: 'remote',
      runtimeKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(withActiveRuntime({ gitUrl: 'g', runtimeKey: 'k' })).toEqual({
      gitUrl: 'g',
      runtime: 'remote',
      runtimeKey: 'k',
    });
    runtimeKind.set('webcontainer');
  });

  it('copies of a Remote project are Remote with their own sandbox', async () => {
    const { copyRuntime } = await import('~/lib/persistence/db');

    const copy = copyRuntime({ runtime: 'remote', runtimeKey: 'original' });
    expect(copy).toEqual({ runtime: 'remote', runtimeKey: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(copy?.runtimeKey).not.toBe('original');
    expect(copyRuntime({ gitUrl: 'g' })).toBeUndefined();
    expect(copyRuntime(undefined)).toBeUndefined();
  });
});

describe('remote-only edition', () => {
  const RO = { remoteOnly: async () => true };

  beforeEach(() => runtimeBlocked.set(false));

  it('always starts new chats on Remote even when WebContainer is saved', async () => {
    const storage = memoryStorage({ [NEXT_RUNTIME_KEY]: 'webcontainer' });

    expect(await resolveRuntimeKind({ pathname: '/', storage, available, ...RO })).toBe('remote');
    expect(runtimeBlocked.get()).toBe(false);
  });

  it('rewrites an old WebContainer chat to Remote metadata, then runs Remote', async () => {
    const writeChatRuntime = vi.fn(async () => undefined);

    const kind = await resolveRuntimeKind({
      pathname: '/chat/abc',
      readChatRuntime: async () => undefined,
      writeChatRuntime,
      available,
      ...RO,
    });

    expect(writeChatRuntime).toHaveBeenCalledWith('abc', 'remote');
    expect(kind).toBe('remote');
  });

  it('does not rewrite a chat that is already Remote', async () => {
    const writeChatRuntime = vi.fn(async () => undefined);

    await resolveRuntimeKind({
      pathname: '/chat/abc',
      readChatRuntime: async () => 'remote',
      writeChatRuntime,
      available,
      ...RO,
    });
    expect(writeChatRuntime).not.toHaveBeenCalled();
  });

  it('stays Remote when the chat is not found (writeChatRuntime throws)', async () => {
    const writeChatRuntime = vi.fn(async () => {
      throw new Error('Chat not found');
    });

    expect(
      await resolveRuntimeKind({
        pathname: '/chat/gone',
        readChatRuntime: async () => undefined,
        writeChatRuntime,
        available,
        ...RO,
      }),
    ).toBe('remote');
  });

  it('blocks instead of allowing WebContainer when the runtime service is unreachable', async () => {
    expect(await resolveRuntimeKind({ pathname: '/', available: async () => false, ...RO })).toBe('remote');
    expect(runtimeBlocked.get()).toBe(true);
    expect(remoteRuntimeMissing.get()).toBe(false);
  });

  it('clears the blocked state once a later resolution succeeds', async () => {
    await resolveRuntimeKind({ pathname: '/', available: async () => false, ...RO });
    await resolveRuntimeKind({ pathname: '/', available, ...RO });
    expect(runtimeBlocked.get()).toBe(false);
  });

  it('fails closed when the remote-only branch throws', async () => {
    expect(
      await resolveRuntimeKind({
        pathname: '/',
        available: async () => {
          throw new Error('boom');
        },
        ...RO,
      }),
    ).toBe('remote');
    expect(runtimeBlocked.get()).toBe(true);
  });

  it('leaves the old behaviour alone when the server is not remote-only', async () => {
    const storage = memoryStorage({ [NEXT_RUNTIME_KEY]: 'webcontainer' });

    expect(await resolveRuntimeKind({ pathname: '/', storage, available, remoteOnly: async () => false })).toBe(
      'webcontainer',
    );
    expect(runtimeBlocked.get()).toBe(false);
  });

  it('an unknown session (remoteOnly rejects) blocks and touches nothing', async () => {
    const storage = memoryStorage({ [NEXT_RUNTIME_KEY]: 'webcontainer' });
    const writeChatRuntime = vi.fn(async () => undefined);
    const readChatRuntime = vi.fn(async () => undefined);

    const unknown = async () => {
      throw new Error('session unknown');
    };

    expect(await resolveRuntimeKind({ pathname: '/', storage, available, remoteOnly: unknown, writeChatRuntime })).toBe(
      'remote',
    );
    expect(
      await resolveRuntimeKind({
        pathname: '/chat/abc',
        storage,
        available,
        remoteOnly: unknown,
        writeChatRuntime,
        readChatRuntime,
      }),
    ).toBe('remote');
    expect(runtimeBlocked.get()).toBe(true);
    expect(writeChatRuntime).not.toHaveBeenCalled();
    expect(readChatRuntime).not.toHaveBeenCalled();
    expect(storage.data.get(NEXT_RUNTIME_KEY)).toBe('webcontainer');

    expect(await resolveRuntimeKind({ pathname: '/', storage, available, remoteOnly: async () => false })).toBe(
      'webcontainer',
    );
    expect(runtimeBlocked.get()).toBe(false);
  });

  it('the default remoteOnly blocks when the session load failed', async () => {
    const session = await import('~/lib/stores/session');
    vi.spyOn(session.sessionLoadFailed, 'get').mockReturnValue(true);

    expect(await resolveRuntimeKind({ pathname: '/', storage: memoryStorage(), available })).toBe('remote');
    expect(runtimeBlocked.get()).toBe(true);
    vi.restoreAllMocks();
  });
});
