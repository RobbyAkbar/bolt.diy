import { beforeEach, describe, expect, it, vi } from 'vitest';

const me = {
  userId: 'u1',
  name: 'Erik',
  email: null,
  role: 'developer',
  runtimeMode: 'hybrid',
  features: { projects: false, orgModels: false },
  logoutUrl: null,
};

let fetchMock: ReturnType<typeof vi.fn>;
let mod: typeof import('./session');

// The load is memoised at module level: a fresh module per test.
beforeEach(async () => {
  vi.resetModules();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  mod = await import('./session');
});

describe('session store', () => {
  it('starts loading with no user', () => {
    expect(mod.sessionStore.get()).toEqual({ status: 'loading', me: null });
  });

  it('loadSession calls /api/me once and fills the store', async () => {
    fetchMock.mockResolvedValue(Response.json(me));

    const [a, b] = await Promise.all([mod.loadSession(), mod.loadSession()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(sessionOf(mod)).toEqual({ status: 'ready', me: a });
    expect(a).toEqual(me);
  });

  it('{ userId: null } -> me null, status ready', async () => {
    fetchMock.mockResolvedValue(Response.json({ userId: null }));
    expect(await mod.loadSession()).toBeNull();
    expect(sessionOf(mod)).toEqual({ status: 'ready', me: null });
  });

  it('a rejected fetch -> me null, status ready, never rejects', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    await expect(mod.loadSession()).resolves.toBeNull();
    expect(sessionOf(mod)).toEqual({ status: 'ready', me: null });
  });

  it('a non-OK response -> me null, status ready', async () => {
    fetchMock.mockResolvedValue(Response.json({ error: 'x' }, { status: 401 }));
    await expect(mod.loadSession()).resolves.toBeNull();
    expect(sessionOf(mod)).toEqual({ status: 'ready', me: null });
  });
});

const sessionOf = (m: typeof mod) => m.sessionStore.get();
