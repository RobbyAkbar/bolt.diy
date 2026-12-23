import { describe, expect, it, vi } from 'vitest';
import { callRuntime, RuntimeError } from './client';

const ctx = (env: Record<string, string | undefined>) => ({ cloudflare: { env } }) as any;
const SECRET = 's'.repeat(32);
const ok = () => vi.fn(async () => Response.json({ ok: 1 }));

describe('callRuntime', () => {
  it('posts JSON with the secret to the default runtime url', async () => {
    const f = ok();

    expect(await callRuntime(ctx({ RAKIT_INTERNAL_SECRET: SECRET }), '/x/git', { op: 'status' }, undefined, f)).toEqual(
      { ok: 1 },
    );

    const [url, init] = f.mock.calls[0] as any;
    expect(url).toBe('http://runtime:7070/x/git');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('x-rakit-internal')).toBe(SECRET);
    expect(init.body).toBe('{"op":"status"}');
    expect(init.redirect).toBe('manual');
  });

  it('times out after 10 s by default or the given milliseconds', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');

    await callRuntime(ctx({ RAKIT_INTERNAL_SECRET: SECRET }), '/p', {}, undefined, ok());
    await callRuntime(ctx({ RAKIT_INTERNAL_SECRET: SECRET }), '/p', {}, 100_000, ok());

    expect(timeout.mock.calls).toEqual([[10_000], [100_000]]);
    timeout.mockRestore();
  });

  it('uses RAKIT_RUNTIME_URL when set', async () => {
    const f = ok();
    await callRuntime(ctx({ RAKIT_INTERNAL_SECRET: SECRET, RAKIT_RUNTIME_URL: 'http://r:1' }), '/p', {}, undefined, f);
    expect((f.mock.calls[0] as any)[0]).toBe('http://r:1/p');
  });

  it('a missing or short secret is 503 and nothing is sent', async () => {
    const f = ok();

    for (const env of [{}, { RAKIT_INTERNAL_SECRET: 'short' }]) {
      await expect(callRuntime(ctx(env), '/p', {}, undefined, f)).rejects.toMatchObject({ status: 503 });
    }

    expect(f).not.toHaveBeenCalled();
  });

  it('a non-2xx carries its status and the runtime error text', async () => {
    const f = vi.fn(async () => Response.json({ error: 'bad sha' }, { status: 400 }));
    const err = await callRuntime(ctx({ RAKIT_INTERNAL_SECRET: SECRET }), '/p', {}, undefined, f).catch((e) => e);

    expect(err).toBeInstanceOf(RuntimeError);
    expect(err).toMatchObject({ status: 400, message: 'bad sha' });
  });

  it('a redirect is not followed and becomes a RuntimeError with its status', async () => {
    const f = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://elsewhere/' } }));
    const err = await callRuntime(ctx({ RAKIT_INTERNAL_SECRET: SECRET }), '/p', {}, undefined, f).catch((e) => e);

    expect(err).toBeInstanceOf(RuntimeError);
    expect(err).toMatchObject({ status: 302 });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('a rejected fetch is 503', async () => {
    const f = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });

    await expect(callRuntime(ctx({ RAKIT_INTERNAL_SECRET: SECRET }), '/p', {}, undefined, f)).rejects.toMatchObject({
      status: 503,
    });
  });
});
