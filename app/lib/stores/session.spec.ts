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

  it('retries once after a failed attempt and uses the second answer', async () => {
    fetchMock.mockRejectedValueOnce(new Error('blip')).mockResolvedValueOnce(Response.json(me));

    expect(await mod.loadSession()).toEqual(me);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mod.sessionLoadFailed.get()).toBe(false);
  });

  it.each([
    ['reject', () => fetchMock.mockRejectedValue(new Error('offline'))],
    ['500', () => fetchMock.mockImplementation(async () => new Response('nope', { status: 500 }))],
    ['non-JSON body', () => fetchMock.mockImplementation(async () => new Response('<html>', { status: 200 }))],
  ])('both attempts failing (%s) -> null, ready, sessionLoadFailed, not memoised', async (_n, arrange) => {
    arrange();

    expect(await mod.loadSession()).toBeNull();
    expect(sessionOf(mod)).toEqual({ status: 'ready', me: null });
    expect(mod.sessionLoadFailed.get()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(Response.json(me));
    expect(await mod.loadSession()).toEqual(me);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mod.sessionLoadFailed.get()).toBe(false);
    expect(sessionOf(mod)).toEqual({ status: 'ready', me });
  });

  it('a 200 body without a userId key (e.g. { error }) is a failed attempt, twice -> sessionLoadFailed', async () => {
    fetchMock.mockImplementation(async () => Response.json({ error: 'x' }));
    await mod.loadSession();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mod.sessionLoadFailed.get()).toBe(true);
  });

  it('every attempt carries a timeout signal', async () => {
    fetchMock.mockResolvedValue(Response.json({ userId: null }));
    await mod.loadSession();
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it('a 200 { userId: null } is a success: one fetch, no failure flag', async () => {
    fetchMock.mockResolvedValue(Response.json({ userId: null }));
    expect(await mod.loadSession()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mod.sessionLoadFailed.get()).toBe(false);
  });
});

const sessionOf = (m: typeof mod) => m.sessionStore.get();
