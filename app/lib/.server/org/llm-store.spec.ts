import { beforeEach, describe, expect, it } from 'vitest';
import {
  deleteOrgModel,
  deleteOrgProviderKey,
  listOrgModels,
  listOrgProviders,
  listQuotas,
  putOrgModel,
  putOrgProvider,
  putQuota,
  readOrgKeys,
  setOrgProviderKey,
} from './llm-store';
import { migrate, MIGRATIONS } from '~/lib/.server/db/migrations';
import { decryptSecret, loadMasterKey, type MasterKey } from '~/lib/.server/settings/crypto';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const mkFor = (n: number) =>
  loadMasterKey({ cloudflare: { env: { SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, n).toString('base64') } } } as any);

describe('llm-store', () => {
  let db: D1Database;
  let mk: MasterKey;
  let mk2: MasterKey;

  beforeEach(async () => {
    db = createTestD1();
    mk = (await mkFor(7))!;
    mk2 = (await mkFor(8))!;
  });

  it('migration 4 is idempotent and adds the usage columns', async () => {
    const m = MIGRATIONS.find((x) => x.version === 4)!;
    await migrate(db);
    await m.up(db);
    await m.up(db);
    expect(m.name).toBe('llm_policy');

    const cols = (await db.prepare('PRAGMA table_info(usage)').all<{ name: string }>()).results.map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['user_id', 'project_id', 'task_class']));
  });

  it('provider key is write-only and bound to AAD org:<provider>', async () => {
    await putOrgProvider(db, { provider: 'OpenAI', enabled: true, baseUrl: null, dataLocation: 'cloud' });
    await setOrgProviderKey(db, mk, 'OpenAI', 'sk-org-1234567890abcd');

    const list = await listOrgProviders(db, mk);
    expect(list[0]).toMatchObject({ hasKey: true, last4: 'abcd', keyUnreadable: false });
    expect(JSON.stringify(list)).not.toContain('sk-org');

    const row = await db
      .prepare('SELECT ciphertext, iv FROM org_providers WHERE provider = ?')
      .bind('OpenAI')
      .first<any>();
    expect(await decryptSecret(mk, 'org', 'OpenAI', row)).toBe('sk-org-1234567890abcd');
    expect(await decryptSecret(mk, 'org', 'Anthropic', row)).toBeNull();
  });

  it('putOrgProvider keeps the stored key; deleteOrgProviderKey clears it; readOrgKeys skips disabled providers', async () => {
    await putOrgProvider(db, { provider: 'OpenAI', enabled: true, baseUrl: null, dataLocation: 'cloud' });
    await setOrgProviderKey(db, mk, 'OpenAI', 'sk-org-1234567890abcd');

    await putOrgProvider(db, { provider: 'OpenAI', enabled: true, baseUrl: 'https://x.test', dataLocation: 'cloud' });
    expect((await listOrgProviders(db, mk))[0]).toMatchObject({ hasKey: true, baseUrl: 'https://x.test' });
    expect(await readOrgKeys(db, mk)).toEqual({ OpenAI: 'sk-org-1234567890abcd' });

    await putOrgProvider(db, { provider: 'OpenAI', enabled: false, baseUrl: null, dataLocation: 'cloud' });
    expect(await readOrgKeys(db, mk)).toEqual({});

    await deleteOrgProviderKey(db, 'OpenAI');
    expect((await listOrgProviders(db, mk))[0]).toMatchObject({ hasKey: false, last4: null });
  });

  it('setOrgProviderKey rejects an unknown provider without leaking the key', async () => {
    const attempt = setOrgProviderKey(db, mk, 'Nope', 'sk-org-1234567890abcd');
    await expect(attempt).rejects.toThrow(/Nope/);
    await expect(attempt).rejects.not.toThrow(/sk-org/);
  });

  it('a key written under another master key is unreadable and not returned', async () => {
    await putOrgProvider(db, { provider: 'OpenAI', enabled: true, baseUrl: null, dataLocation: 'cloud' });
    await setOrgProviderKey(db, mk, 'OpenAI', 'sk-org-1234567890abcd');

    expect((await listOrgProviders(db, mk2))[0].keyUnreadable).toBe(true);
    expect(await readOrgKeys(db, mk2)).toEqual({});
    expect(await readOrgKeys(db, null)).toEqual({});
  });

  it('model ids round-trip exactly', async () => {
    const model = 'meta-llama/llama-3.1-8b:free';
    await putOrgModel(db, {
      provider: 'OpenRouter',
      model,
      label: null,
      tier: 'C',
      contextWindow: 8192,
      enabled: true,
    });
    expect((await listOrgModels(db))[0].model).toBe(model);
    await deleteOrgModel(db, 'OpenRouter', model);
    expect(await listOrgModels(db)).toEqual([]);
  });

  it('quotas upsert on (scope, scopeId) with period month', async () => {
    await putQuota(db, { scope: 'role', scopeId: 'business', tokenLimit: 100 });
    await putQuota(db, { scope: 'role', scopeId: 'business', tokenLimit: 200 });
    expect(await listQuotas(db)).toEqual([{ scope: 'role', scopeId: 'business', tokenLimit: 200 }]);

    const row = await db.prepare('SELECT period FROM quotas').first<{ period: string }>();
    expect(row?.period).toBe('month');
  });
});
