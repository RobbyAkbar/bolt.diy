import { readEnv, type UsageContext } from '~/lib/.server/usage/identity';

export type MasterKey = { key: CryptoKey; fingerprint: string; version: 1 };

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const cache = new Map<string, MasterKey>();

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const aad = (userId: string, name: string) => new TextEncoder().encode(`${userId}:${name}`);

export async function loadMasterKey(context: UsageContext): Promise<MasterKey | null> {
  const raw = readEnv(context, 'SECRETS_ENCRYPTION_KEY')?.trim();

  if (!raw || !BASE64.test(raw)) {
    return null;
  }

  const cached = cache.get(raw);

  if (cached) {
    return cached;
  }

  try {
    const bytes = fromBase64(raw);

    if (bytes.length !== 32) {
      return null;
    }

    const key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const fingerprint = Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, '0')).join('');
    const mk: MasterKey = { key, fingerprint, version: 1 };
    cache.set(raw, mk);

    return mk;
  } catch {
    return null;
  }
}

export async function encryptSecret(mk: MasterKey, userId: string, name: string, value: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(userId, name) },
    mk.key,
    new TextEncoder().encode(value),
  );

  return { ciphertext: toBase64(new Uint8Array(data)), iv: toBase64(iv) };
}

export async function decryptSecret(
  mk: MasterKey,
  userId: string,
  name: string,
  row: { ciphertext: string; iv: string },
): Promise<string | null> {
  try {
    const data = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(row.iv), additionalData: aad(userId, name) },
      mk.key,
      fromBase64(row.ciphertext),
    );

    return new TextDecoder().decode(data);
  } catch {
    return null;
  }
}
