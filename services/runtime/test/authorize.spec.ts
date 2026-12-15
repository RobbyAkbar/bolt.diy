import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  it('app unreachable: access denied, volume retained, not cached', async () => {
    fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    expect(await ask(q)).toEqual({ access: 'none', quotaOwner: null, retain: true });
    expect(await ask(q)).toMatchObject({ access: 'read' });
  });

  it('non-2xx and malformed bodies fail closed and are not cached', async () => {
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 404 }));
    expect(await ask(q)).toEqual({ access: 'none', quotaOwner: null, retain: true });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ access: 'admin' }), { status: 200 }));
    expect(await ask(q)).toEqual({ access: 'none', quotaOwner: null, retain: true });
    expect(await ask(q)).toMatchObject({ access: 'read' });
  });

  it('orders access levels', () => {
    expect(allows('write', 'read')).toBe(true);
    expect(allows('read', 'write')).toBe(false);
    expect(allows('none', 'read')).toBe(false);
  });
});
