import { beforeEach, describe, expect, it } from 'vitest';
import { loadMasterKey, type MasterKey } from './crypto';
import {
  deleteSecret,
  getSettings,
  isSecretName,
  listSecrets,
  normalizeSecretValue,
  parseSettings,
  putSecret,
  putSettings,
  readSecrets,
} from './store';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const keyFor = (n: number) =>
  loadMasterKey({ cloudflare: { env: { SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, n).toString('base64') } } } as any);

describe('settings store', () => {
  let db: any;
  let mk: MasterKey;
  let mk2: MasterKey;

  beforeEach(async () => {
    db = createTestD1();
    mk = (await keyFor(7))!;
    mk2 = (await keyFor(9))!;
  });

  it('settings round-trip and are per user', async () => {
    const s = { providers: { OpenAI: { enabled: true } }, selectedProvider: 'OpenAI' };
    await putSettings(db, 'a', s);
    expect(await getSettings(db, 'a')).toEqual(s);
    expect(await getSettings(db, 'b')).toBeNull();
  });

  it('a corrupt settings row reads as no settings', async () => {
    await putSettings(db, 'a', { providers: {} });
    await db.prepare("UPDATE user_settings SET settings = '{oops' WHERE user_id = 'a'").run();
    expect(await getSettings(db, 'a')).toBeNull();
  });

  it('parseSettings rejects bad shapes', () => {
    expect(parseSettings({ providers: [] })).toBeNull();
    expect(parseSettings({ providers: { OpenAI: 'x' } })).toBeNull();
    expect(parseSettings({ providers: {}, selectedModel: 3 })).toBeNull();
    expect(parseSettings({ providers: { X: { baseUrl: 'x'.repeat(70000) } } })).toBeNull();
    expect(parseSettings({ providers: {}, extra: 1 })).toEqual({ providers: {} });
  });

  it('secrets are isolated', async () => {
    await putSecret(db, mk, 'a', 'OpenAI', 'sk-aaaaaaaaaaaa1234');
    expect(await readSecrets(db, mk, 'b')).toEqual({});
    expect(await readSecrets(db, mk, 'a')).toEqual({ OpenAI: 'sk-aaaaaaaaaaaa1234' });
  });

  it('git.* secrets are not provider keys: skipped by readSecrets and listSecrets', async () => {
    await putSecret(db, mk, 'a', 'OpenAI', 'sk-aaaaaaaaaaaa1234');
    await putSecret(db, mk, 'a', 'git.abc', 'glpat-aaaaaaaaaaaa1234');
    expect(await readSecrets(db, mk, 'a')).toEqual({ OpenAI: 'sk-aaaaaaaaaaaa1234' });
    expect(Object.keys(await listSecrets(db, 'a', mk))).toEqual(['OpenAI']);
  });

  it('listing never contains the value and has last4', async () => {
    await putSecret(db, mk, 'a', 'OpenAI', 'sk-aaaaaaaaaaaa1234');
    await putSecret(db, mk, 'a', 'Short', '12345678');

    const list = await listSecrets(db, 'a', mk);
    expect(JSON.stringify(list)).not.toContain('sk-aaaaaaaaaaaa');
    expect(list.OpenAI.last4).toBe('1234');
    expect(list.OpenAI.unreadable).toBe(false);
    expect(list.Short.last4).toBeNull();
  });

  it('rows from another master key are unreadable and not used', async () => {
    await putSecret(db, mk, 'a', 'OpenAI', 'sk-aaaaaaaaaaaa1234');
    expect((await listSecrets(db, 'a', mk2)).OpenAI.unreadable).toBe(true);
    expect(await readSecrets(db, mk2, 'a')).toEqual({});
    expect((await listSecrets(db, 'a', null)).OpenAI.unreadable).toBe(true);
  });

  it('a new put under the current key makes the row readable again', async () => {
    await putSecret(db, mk, 'a', 'OpenAI', 'sk-aaaaaaaaaaaa1234');
    await putSecret(db, mk2, 'a', 'OpenAI', 'sk-bbbbbbbbbbbb5678');
    expect((await listSecrets(db, 'a', mk2)).OpenAI.unreadable).toBe(false);
    expect(await readSecrets(db, mk2, 'a')).toEqual({ OpenAI: 'sk-bbbbbbbbbbbb5678' });
  });

  it("a ciphertext copied to another user's row fails", async () => {
    await putSecret(db, mk, 'a', 'OpenAI', 'sk-aaaaaaaaaaaa1234');
    await db
      .prepare(
        "INSERT INTO user_secrets (user_id, name, ciphertext, iv, key_version, key_fp, last4, updated_at) SELECT 'b', name, ciphertext, iv, key_version, key_fp, last4, updated_at FROM user_secrets WHERE user_id = 'a'",
      )
      .run();
    expect(await readSecrets(db, mk, 'b')).toEqual({});
  });

  it('deleteSecret removes the row', async () => {
    await putSecret(db, mk, 'a', 'OpenAI', 'sk-aaaaaaaaaaaa1234');
    await deleteSecret(db, 'a', 'OpenAI');
    expect(await listSecrets(db, 'a', mk)).toEqual({});
  });

  it('name and value validation', () => {
    expect(isSecretName('Z.ai')).toBe(true);
    expect(isSecretName('VITE_GITHUB_ACCESS_TOKEN')).toBe(true);
    expect(isSecretName('a/b')).toBe(false);
    expect(isSecretName('')).toBe(false);
    expect(isSecretName('a'.repeat(65))).toBe(false);
    expect(normalizeSecretValue('  sk-x\n')).toBe('sk-x');
    expect(normalizeSecretValue('   ')).toBeNull();
    expect(normalizeSecretValue(5)).toBeNull();
    expect(normalizeSecretValue('a'.repeat(4097))).toBeNull();
  });
});
