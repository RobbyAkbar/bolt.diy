import { decryptSecret, encryptSecret, type MasterKey } from './crypto';
import { ensureHistorySchema } from '~/lib/.server/history/users';
import type { IProviderSetting } from '~/types/model';

export type AccountSettings = {
  providers: Record<string, IProviderSetting>;
  selectedProvider?: string;
  selectedModel?: string;
};
export type SecretInfo = { last4: string | null; unreadable: boolean; updatedAt: string };

const MAX_SETTINGS_BYTES = 64 * 1024;
const MAX_SECRET_CHARS = 4096;
const schemaReady = new WeakMap<D1Database, Promise<void>>();

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS user_settings (user_id TEXT PRIMARY KEY, settings TEXT, updated_at TEXT)',
  'CREATE TABLE IF NOT EXISTS user_secrets (user_id TEXT, name TEXT, ciphertext TEXT, iv TEXT, key_version INTEGER, key_fp TEXT, last4 TEXT, updated_at TEXT, PRIMARY KEY (user_id, name))',
];

export function ensureSettingsSchema(db: D1Database): Promise<void> {
  let ready = schemaReady.get(db);

  if (!ready) {
    ready = (async () => {
      await ensureHistorySchema(db);

      for (const sql of SCHEMA) {
        await db.prepare(sql).run();
      }
    })();

    // A failed attempt is forgotten so the next request retries.
    ready.catch(() => schemaReady.delete(db));
    schemaReady.set(db, ready);
  }

  return ready;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseSettings(body: unknown): AccountSettings | null {
  if (!isPlainObject(body) || !isPlainObject(body.providers)) {
    return null;
  }

  const { providers, selectedProvider, selectedModel } = body;

  if (!Object.values(providers).every(isPlainObject)) {
    return null;
  }

  for (const v of [selectedProvider, selectedModel]) {
    if (v !== undefined && typeof v !== 'string') {
      return null;
    }
  }

  const settings: AccountSettings = { providers: providers as Record<string, IProviderSetting> };

  if (selectedProvider !== undefined) {
    settings.selectedProvider = selectedProvider as string;
  }

  if (selectedModel !== undefined) {
    settings.selectedModel = selectedModel as string;
  }

  return new TextEncoder().encode(JSON.stringify(settings)).length > MAX_SETTINGS_BYTES ? null : settings;
}

export const isSecretName = (name: string) => /^[A-Za-z0-9_.-]{1,64}$/.test(name);

export function normalizeSecretValue(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }

  const v = value.trim();

  return v && v.length <= MAX_SECRET_CHARS ? v : null;
}

export async function getSettings(db: D1Database, userId: string): Promise<AccountSettings | null> {
  await ensureSettingsSchema(db);

  const row = await db
    .prepare('SELECT settings FROM user_settings WHERE user_id = ?')
    .bind(userId)
    .first<{ settings: string }>();

  if (!row) {
    return null;
  }

  try {
    return JSON.parse(row.settings) as AccountSettings;
  } catch {
    console.warn('user settings unreadable');

    return null;
  }
}

export async function putSettings(db: D1Database, userId: string, settings: AccountSettings): Promise<void> {
  await ensureSettingsSchema(db);
  await db
    .prepare(
      'INSERT INTO user_settings (user_id, settings, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at',
    )
    .bind(userId, JSON.stringify(settings), new Date().toISOString())
    .run();
}

export async function listSecrets(
  db: D1Database,
  userId: string,
  mk: MasterKey | null,
): Promise<Record<string, SecretInfo>> {
  await ensureSettingsSchema(db);

  const { results } = await db
    .prepare('SELECT name, key_fp, last4, updated_at FROM user_secrets WHERE user_id = ?')
    .bind(userId)
    .all<{ name: string; key_fp: string; last4: string | null; updated_at: string }>();

  return Object.fromEntries(
    results.map((r) => [
      r.name,
      { last4: r.last4, unreadable: !mk || r.key_fp !== mk.fingerprint, updatedAt: r.updated_at },
    ]),
  );
}

export async function putSecret(
  db: D1Database,
  mk: MasterKey,
  userId: string,
  name: string,
  value: string,
): Promise<void> {
  await ensureSettingsSchema(db);

  const { ciphertext, iv } = await encryptSecret(mk, userId, name, value);

  await db
    .prepare(
      'INSERT INTO user_secrets (user_id, name, ciphertext, iv, key_version, key_fp, last4, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, name) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, key_version = excluded.key_version, key_fp = excluded.key_fp, last4 = excluded.last4, updated_at = excluded.updated_at',
    )
    .bind(
      userId,
      name,
      ciphertext,
      iv,
      mk.version,
      mk.fingerprint,
      value.length >= 12 ? value.slice(-4) : null,
      new Date().toISOString(),
    )
    .run();
}

export async function deleteSecret(db: D1Database, userId: string, name: string): Promise<void> {
  await ensureSettingsSchema(db);
  await db.prepare('DELETE FROM user_secrets WHERE user_id = ? AND name = ?').bind(userId, name).run();
}

export async function readSecrets(db: D1Database, mk: MasterKey, userId: string): Promise<Record<string, string>> {
  await ensureSettingsSchema(db);

  const { results } = await db
    .prepare('SELECT name, ciphertext, iv FROM user_secrets WHERE user_id = ? AND key_fp = ?')
    .bind(userId, mk.fingerprint)
    .all<{ name: string; ciphertext: string; iv: string }>();

  const out: Record<string, string> = {};

  for (const r of results) {
    const value = await decryptSecret(mk, userId, r.name, r);

    if (value === null) {
      console.warn(`user secret ${r.name} unreadable`);
    } else {
      out[r.name] = value;
    }
  }

  return out;
}
