import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { allows, createAuthorize } from '../src/authorize.js';

const SECRET = 's3cret';
const q = { subject: 'u1', sandboxId: 'abc' };

describe('authorize client', () => {
  let clock: number;
  let fetchMock: ReturnType<typeof vi.fn>;
  let ask: ReturnType<typeof createAuthorize>;

  const ok = () => new Response(JSON.stringify({ access: 'read', quotaOwner: 'u1', retain: true }), { status: 200 });

  beforeEach(() => {
    clock = 1_000;
    fetchMock = vi.fn(async () => ok());
    ask = createAuthorize({
      url: 'http://app/api/internal/authorize',
      secret: SECRET,
      fetch: fetchMock as unknown as typeof fetch,
      now: () => clock,
    });
  });

  it('sends the secret and query, and caches for 60 seconds', async () => {
    await ask(q);
    clock += 59_999;
    await ask(q);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    clock += 2;
    await ask(q);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: expect.objectContaining({ 'x-rakit-internal': SECRET }),
      body: JSON.stringify(q),
    });
  });

  it('fresh skips a cached grant and returns the new answer', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ access: 'write', quotaOwner: 'u1', retain: true }), { status: 200 }),
    );
    expect((await ask(q, 'read')).access).toBe('write');
    expect((await ask(q, 'read')).access).toBe('write');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect((await ask(q, 'read', { fresh: true })).access).toBe('read');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await ask(q, 'read')).access).toBe('read');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('asks again after 5 seconds when the cached answer does not meet the need', async () => {
    await ask(q, 'read');
    clock += 4_000;
    await ask(q, 'write');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    clock += 2_000;
    await ask(q, 'write');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  afterEach(() => vi.restoreAllMocks());

  const UNAVAILABLE = { access: 'none', quotaOwner: null, retain: true, unavailable: true };
  const DENIED = { access: 'none', quotaOwner: null, retain: true };

  it('app unreachable, a 5xx or a non-JSON answer: unavailable (not a denial), volume retained, not cached', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await ask(q)).toEqual(UNAVAILABLE);
    fetchMock.mockResolvedValueOnce(new Response('bad gateway', { status: 502 }));
    expect(await ask(q)).toEqual(UNAVAILABLE);
    fetchMock.mockResolvedValueOnce(new Response('<html>', { status: 200 }));
    expect(await ask(q)).toEqual(UNAVAILABLE);
    expect(await ask(q)).toMatchObject({ access: 'read' });
    expect(log).toHaveBeenCalled();
  });

  it('a 4xx or a malformed grant is a denial, and is not cached', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 404 }));
    expect(await ask(q)).toEqual(DENIED);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ access: 'admin' }), { status: 200 }));
    expect(await ask(q)).toEqual(DENIED);
    expect(await ask(q)).toMatchObject({ access: 'read' });
  });

  it('shares one request between calls made at the same time, except fresh ones', async () => {
    await Promise.all([ask(q), ask(q, 'read'), ask(q, 'write')]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    clock += 60_001;
    await Promise.all([ask(q), ask(q, 'read', { fresh: true }), ask({ ...q, subject: 'u2' })]);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // A failed request is not kept.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    clock += 60_001;
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await Promise.all([ask(q), ask(q)])).toEqual([UNAVAILABLE, UNAVAILABLE]);
    expect(await ask(q)).toMatchObject({ access: 'read' });
  });

  it('asks about an app under a cache key of its own and hands its profile on', async () => {
    const profile = { name: 'José', email: null };
    fetchMock.mockImplementation(async () =>
      Response.json({ access: 'read', quotaOwner: null, retain: true, profile, extra: 1 }),
    );

    expect(await ask({ subject: 'u1', app: 'abc' })).toEqual({
      access: 'read',
      quotaOwner: null,
      retain: true,
      profile,
    });
    expect(fetchMock.mock.calls[0][1].body).toBe(JSON.stringify({ subject: 'u1', app: 'abc' }));
    await ask({ subject: 'u1', app: 'abc' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await ask({ subject: 'u1', sandboxId: 'abc' });
    await ask({ subject: 'u1', host: 'abc' });
    await ask({ subject: 'u1', app: 'other' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it.each([null, 'x', {}, { name: 1, email: null }, { name: 'x' }, { name: 'x', email: 1 }])(
    'a malformed profile %j is a denial',
    async (profile) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      fetchMock.mockResolvedValueOnce(Response.json({ access: 'read', quotaOwner: null, retain: true, profile }));
      expect(await ask({ subject: 'u1', app: 'abc' })).toEqual(DENIED);
    },
  );

  it('logs a failed lookup at most once a minute, naming the cause but never the secret', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await ask(q);
    await ask(q);
    clock += 59_000;
    await ask(q);
    expect(log).toHaveBeenCalledTimes(1);

    clock += 2_000;
    fetchMock.mockResolvedValue(new Response('down', { status: 503 }));
    await ask(q);
    expect(log).toHaveBeenCalledTimes(2);

    const lines = log.mock.calls.map((args) => args.join(' '));
    expect(lines[0]).toContain('TypeError');
    expect(lines[1]).toContain('503');
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  it('aborts a hung lookup after the timeout and reports the app as unavailable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const hung = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal!.addEventListener('abort', () => reject(init.signal!.reason)),
        ),
    );
    const slow = createAuthorize({
      url: 'http://app/api/internal/authorize',
      secret: SECRET,
      fetch: hung as unknown as typeof fetch,
      timeoutMs: 20,
    });

    expect(await slow(q)).toEqual(UNAVAILABLE);
  });

  it('orders access levels', () => {
    expect(allows('write', 'read')).toBe(true);
    expect(allows('read', 'write')).toBe(false);
    expect(allows('none', 'read')).toBe(false);
  });
});
