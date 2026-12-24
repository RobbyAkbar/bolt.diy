import { describe, expect, it } from 'vitest';
import { action as secretAction, loader as secretLoader } from './api.user-secrets.$name';
import { action as settingsAction, loader as settingsLoader } from './api.user-settings';
import { createTestR2 } from '~/lib/.server/history/test-r2';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const key = (n: number) => Buffer.alloc(32, n).toString('base64');

const setup = () => {
  const env: Record<string, unknown> = {
    AUTH_USER_HEADER: 'X-Auth-User',
    USAGE_DB: createTestD1(),
    HISTORY_BLOBS: createTestR2(),
    SECRETS_ENCRYPTION_KEY: key(7),
  };

  const context = { cloudflare: { env } } as any;

  const call = (fn: any, user: string | null, init: RequestInit = {}, params: any = {}) =>
    fn({
      request: new Request('http://x/api', {
        ...init,
        headers: {
          ...(user ? { 'X-Auth-User': user } : {}),
          ...(typeof init.body === 'string'
            ? { 'Content-Length': String(new TextEncoder().encode(init.body).length) }
            : {}),
        },
      }),
      context,
      params,
    }) as Promise<Response>;

  const get = async (user: string) => (await call(settingsLoader, user)).json() as Promise<any>;

  const put = (user: string | null, name: string, value: unknown) =>
    call(secretAction, user, { method: 'PUT', body: JSON.stringify({ value }) }, { name });

  const del = (user: string, name: string) => call(secretAction, user, { method: 'DELETE' }, { name });

  return { env, call, get, put, del };
};

describe('user settings routes', () => {
  it('PUT /api/user-secrets/git.* → 400', async () => {
    const { put } = setup();
    expect((await put('ann', 'git.abc', 'glpat-aaaaaaaaaaaa1234')).status).toBe(400);
  });

  it('404 when AUTH_USER_HEADER is unset, with no-store', async () => {
    const { env, call } = setup();
    delete env.AUTH_USER_HEADER;

    const res = await call(settingsLoader, 'ann');
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('401 without the header, with no-store', async () => {
    const { call, put } = setup();

    for (const res of [await call(settingsLoader, null), await put(null, 'OpenAI', 'sk-x')]) {
      expect(res.status).toBe(401);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('GET for a new user', async () => {
    const { call } = setup();
    const res = await call(settingsLoader, 'ann');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ settings: null, keysEnabled: true, secrets: {} });
  });

  it('saved key is listed but never returned', async () => {
    const { call, put } = setup();
    const res = await put('ann', 'OpenAI', '  sk-test-abcdefgh9876\n');
    expect(res.status).toBe(204);
    expect(res.headers.get('cache-control')).toBe('no-store');

    const text = await (await call(settingsLoader, 'ann')).text();
    expect(text).not.toContain('sk-test');
    expect(JSON.parse(text).secrets.OpenAI.last4).toBe('9876');
  });

  it('Z.ai round-trips', async () => {
    const { get, put } = setup();
    expect((await put('ann', 'Z.ai', 'sk-zzzzzzzz1234')).status).toBe(204);
    expect((await get('ann')).secrets['Z.ai'].last4).toBe('1234');
  });

  it('another user cannot see or delete it', async () => {
    const { get, put, del } = setup();
    await put('ann', 'OpenAI', 'sk-test-abcdefgh9876');
    expect((await get('bob')).secrets).toEqual({});
    expect((await del('bob', 'OpenAI')).status).toBe(204);
    expect(Object.keys((await get('ann')).secrets)).toEqual(['OpenAI']);
    await del('ann', 'OpenAI');
    expect((await get('ann')).secrets).toEqual({});
  });

  it('without a master key', async () => {
    const { env, get, put, del } = setup();
    const withKey = env.SECRETS_ENCRYPTION_KEY;
    delete env.SECRETS_ENCRYPTION_KEY;

    expect((await get('ann')).keysEnabled).toBe(false);

    const res = await put('ann', 'OpenAI', 'sk-test-abcdefgh9876');
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'Key storage is not configured' });
    expect((await del('ann', 'OpenAI')).status).toBe(204);

    env.SECRETS_ENCRYPTION_KEY = withKey;
    expect((await get('ann')).secrets).toEqual({});
  });

  it('master key changed', async () => {
    const { env, get, put } = setup();
    await put('ann', 'OpenAI', 'sk-test-abcdefgh9876');
    env.SECRETS_ENCRYPTION_KEY = key(9);
    expect((await get('ann')).secrets.OpenAI.unreadable).toBe(true);
    await put('ann', 'OpenAI', 'sk-test-abcdefgh9876');
    expect((await get('ann')).secrets.OpenAI.unreadable).toBe(false);
  });

  it('bad input', async () => {
    const { call, put } = setup();
    expect((await put('ann', 'a/b', 'sk-x')).status).toBe(400);

    const empty = await put('ann', 'OpenAI', '');
    expect(empty.status).toBe(400);
    expect(empty.headers.get('cache-control')).toBe('no-store');

    const bad = await call(settingsAction, 'ann', { method: 'PUT', body: JSON.stringify({ providers: [] }) });
    expect(bad.status).toBe(400);
    expect(bad.headers.get('cache-control')).toBe('no-store');
  });

  it('413 without Content-Length, wrong methods are 405, all no-store', async () => {
    const { call } = setup();
    const big = await call(secretAction, 'ann', { method: 'PUT' }, { name: 'OpenAI' });
    expect(big.status).toBe(413);
    expect(big.headers.get('cache-control')).toBe('no-store');

    for (const res of [
      await call(settingsAction, 'ann', { method: 'DELETE' }),
      await call(secretAction, 'ann', { method: 'POST' }, { name: 'OpenAI' }),
      await call(secretLoader, 'ann', {}, { name: 'OpenAI' }),
    ]) {
      expect(res.status).toBe(405);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('settings round-trip', async () => {
    const { call, get } = setup();
    const settings = { providers: { OpenAI: { enabled: true } }, selectedModel: 'gpt-x' };
    const res = await call(settingsAction, 'ann', { method: 'PUT', body: JSON.stringify(settings) });
    expect(res.status).toBe(204);
    expect((await get('ann')).settings).toEqual(settings);
  });
});
