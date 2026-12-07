import { beforeEach, describe, expect, it } from 'vitest';
import { loader } from './api.check-env-key';
import { createTestR2 } from '~/lib/.server/history/test-r2';
import { resolveUserId } from '~/lib/.server/history/users';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import { deleteSecret, putSecret } from '~/lib/.server/settings/store';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

describe('api.check-env-key in server mode', () => {
  let db: any;
  let env: any;
  let userId: string;

  const check = async () => {
    const request = new Request('http://x/api/check-env-key?provider=OpenAI', { headers: { 'X-Auth-User': 'ann' } });
    const res = await (loader as any)({ request, context: { cloudflare: { env } }, params: {} });

    return (await res.json()).isSet;
  };

  beforeEach(async () => {
    db = createTestD1();
    env = {
      AUTH_USER_HEADER: 'X-Auth-User',
      USAGE_DB: db,
      HISTORY_BLOBS: createTestR2(),
      SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    };
    userId = await resolveUserId(db, 'basic', 'ann');
  });

  it('counts the stored account key and stops once it is deleted', async () => {
    const mk = (await loadMasterKey({ cloudflare: { env } }))!;
    await putSecret(db, mk, userId, 'OpenAI', 'sk-server-xxxxxxxx');
    expect(await check()).toBe(true);

    await deleteSecret(db, userId, 'OpenAI');

    const saved = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    try {
      expect(await check()).toBe(false);
    } finally {
      if (saved !== undefined) {
        process.env.OPENAI_API_KEY = saved;
      }
    }
  });
});
