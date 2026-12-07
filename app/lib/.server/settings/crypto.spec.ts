import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, loadMasterKey } from './crypto';

const KEY = Buffer.alloc(32, 7).toString('base64');
const ctx = (v: string | undefined) => ({ cloudflare: { env: { SECRETS_ENCRYPTION_KEY: v } } }) as any;

describe('settings crypto', () => {
  it('round-trips a value', async () => {
    const mk = (await loadMasterKey(ctx(KEY)))!;
    const row = await encryptSecret(mk, 'u1', 'OpenAI', 'sk-abc');
    expect(await decryptSecret(mk, 'u1', 'OpenAI', row)).toBe('sk-abc');
  });

  it('uses a fresh IV per value', async () => {
    const mk = (await loadMasterKey(ctx(KEY)))!;
    const a = await encryptSecret(mk, 'u1', 'OpenAI', 'sk-abc');
    const b = await encryptSecret(mk, 'u1', 'OpenAI', 'sk-abc');
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
  });

  it('fails for another user or name', async () => {
    const mk = (await loadMasterKey(ctx(KEY)))!;
    const row = await encryptSecret(mk, 'u1', 'OpenAI', 'sk-abc');
    expect(await decryptSecret(mk, 'u2', 'OpenAI', row)).toBeNull();
    expect(await decryptSecret(mk, 'u1', 'Anthropic', row)).toBeNull();
  });

  it('fails on tampered ciphertext', async () => {
    const mk = (await loadMasterKey(ctx(KEY)))!;
    const row = await encryptSecret(mk, 'u1', 'OpenAI', 'sk-abc');
    const bytes = Buffer.from(row.ciphertext, 'base64');
    bytes[0] ^= 1;
    expect(await decryptSecret(mk, 'u1', 'OpenAI', { ...row, ciphertext: bytes.toString('base64') })).toBeNull();
  });

  it('rejects missing, non-base64 and 16-byte keys', async () => {
    expect(await loadMasterKey(ctx(undefined))).toBeNull();
    expect(await loadMasterKey(ctx('not base64!'))).toBeNull();
    expect(await loadMasterKey(ctx(Buffer.alloc(16).toString('base64')))).toBeNull();
  });

  it('fingerprint differs between keys and is stable for one key', async () => {
    const a = (await loadMasterKey(ctx(KEY)))!;
    const a2 = (await loadMasterKey(ctx(KEY)))!;
    const b = (await loadMasterKey(ctx(Buffer.alloc(32, 8).toString('base64'))))!;
    expect(a.fingerprint).toBe(a2.fingerprint);
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it('ciphertext does not contain the plain value', async () => {
    const mk = (await loadMasterKey(ctx(KEY)))!;
    const { ciphertext } = await encryptSecret(mk, 'u1', 'OpenAI', 'sk-abc');
    expect(atob(ciphertext)).not.toContain('sk-abc');
  });
});
