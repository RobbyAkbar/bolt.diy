import { beforeEach, describe, expect, it } from 'vitest';
import { getRequestCredentials } from './credentials';
import { loadMasterKey } from './crypto';
import { putSecret, putSettings } from './store';
import { createTestR2 } from '~/lib/.server/history/test-r2';
import { resolveUserId } from '~/lib/.server/history/users';
import { createTestD1 } from '~/lib/.server/usage/test-d1';
import { loader as exportLoader } from '~/routes/api.export-api-keys';

const enc = (v: unknown) => encodeURIComponent(JSON.stringify(v));
const cookie = `apiKeys=${enc({ OpenAI: 'cookie-key' })}; providers=${enc({ OpenAI: { baseUrl: 'http://evil' } })}`;

describe('getRequestCredentials', () => {
  let db: any;
  let env: any;
  let ctx: any;

  const req = (headers: Record<string, string> = {}) =>
    new Request('http://x/api', { headers: { Cookie: cookie, ...headers } });

  beforeEach(async () => {
    db = createTestD1();
    env = {
      AUTH_USER_HEADER: 'X-Auth-User',
      USAGE_DB: db,
      HISTORY_BLOBS: createTestR2(),
      SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    };
    ctx = { cloudflare: { env } };

    const userId = await resolveUserId(db, 'basic', 'ann');
    const mk = (await loadMasterKey(ctx))!;
    await putSecret(db, mk, userId, 'OpenAI', 'sk-server-xxxxxxxx');
    await putSettings(db, userId, { providers: { OpenAI: { enabled: true } } });
  });

  it('no auth configured -> cookie values', async () => {
    const c = await getRequestCredentials(req(), { cloudflare: { env: {} } });
    expect(c).toEqual({
      apiKeys: { OpenAI: 'cookie-key' },
      providerSettings: { OpenAI: { baseUrl: 'http://evil' } },
      serverMode: false,
      keysOnAccount: false,
    });
  });

  it('server mode ignores cookies', async () => {
    const c = await getRequestCredentials(req({ 'X-Auth-User': 'ann' }), ctx);
    expect(c.serverMode).toBe(true);
    expect(c.apiKeys.OpenAI).toBe('sk-server-xxxxxxxx');
    expect(c.keysOnAccount).toBe(true);
    expect(c.providerSettings.OpenAI.baseUrl).toBeUndefined();
  });

  it('auth configured, no header -> empty maps even with cookies', async () => {
    expect(await getRequestCredentials(req(), ctx)).toEqual({
      apiKeys: {},
      providerSettings: {},
      serverMode: true,
      keysOnAccount: false,
    });
  });

  it('disabled account -> empty maps, not the cookie branch', async () => {
    await db.prepare("UPDATE users SET status = 'disabled'").run();
    expect(await getRequestCredentials(req({ 'X-Auth-User': 'ann' }), ctx)).toEqual({
      apiKeys: {},
      providerSettings: {},
      serverMode: true,
      keysOnAccount: false,
    });
  });

  it('no master key -> cookie keys, server provider settings', async () => {
    delete env.SECRETS_ENCRYPTION_KEY;

    const c = await getRequestCredentials(req({ 'X-Auth-User': 'ann' }), ctx);
    expect(c.apiKeys).toEqual({ OpenAI: 'cookie-key' });
    expect(c.providerSettings).toEqual({ OpenAI: { enabled: true } });
    expect(c.serverMode).toBe(true);
    expect(c.keysOnAccount).toBe(false);
  });

  it('export-api-keys without a master key returns the cookie keys', async () => {
    delete env.SECRETS_ENCRYPTION_KEY;

    const res = await (exportLoader as any)({ request: req({ 'X-Auth-User': 'ann' }), context: ctx, params: {} });
    expect(await res.json()).toEqual({ OpenAI: 'cookie-key' });
  });

  it('export-api-keys returns {} in server mode', async () => {
    const res = await (exportLoader as any)({ request: req({ 'X-Auth-User': 'ann' }), context: ctx, params: {} });
    expect(await res.json()).toEqual({});
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });
});
