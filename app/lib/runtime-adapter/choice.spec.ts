import { describe, expect, it, vi } from 'vitest';
import { NEXT_RUNTIME_KEY, remoteRuntimeMissing, resolveRuntimeKind, setRuntimeChoice } from './choice';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));

  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    data,
  } as unknown as Storage & { data: Map<string, string> };
}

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
