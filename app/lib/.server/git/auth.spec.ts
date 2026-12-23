import { beforeEach, describe, expect, it } from 'vitest';
import { resolveGitAuth } from './auth';
import { createGitHost, gitSecretName, type GitHost } from './store';
import type { OrgEnv, Role } from '~/lib/.server/org/auth';
import { loadMasterKey, type MasterKey } from '~/lib/.server/settings/crypto';
import { putSecret } from '~/lib/.server/settings/store';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const KEY = Buffer.alloc(32, 7).toString('base64');
const ctx = (withKey = true) => ({ cloudflare: { env: withKey ? { SECRETS_ENCRYPTION_KEY: KEY } : {} } }) as any;

describe('resolveGitAuth', () => {
  let db: D1Database;
  let mk: MasterKey;

  const envOf = (role: Role) => ({ db, userId: 'u1', user: { role } }) as unknown as OrgEnv;

  const host = async (allowUserTokens: boolean): Promise<GitHost> =>
    createGitHost(db, mk, {
      kind: 'gitlab',
      name: 'GL',
      baseUrl: 'https://git.corp',
      allowUserTokens,
      defaultNamespace: null,
      token: 'svc-token-000000',
    });

  beforeEach(async () => {
    db = createTestD1() as any;
    mk = (await loadMasterKey(ctx()))!;
  });

  it('read → service token even when the user has one', async () => {
    const h = await host(true);
    await putSecret(db, mk, 'u1', gitSecretName(h.id), 'user-token-00000');
    expect(await resolveGitAuth(envOf('developer'), ctx(), h, 'read')).toEqual({
      token: 'svc-token-000000',
      source: 'service',
    });
  });

  it('write with a stored user token → user', async () => {
    const h = await host(true);
    await putSecret(db, mk, 'u1', gitSecretName(h.id), 'user-token-00000');
    expect(await resolveGitAuth(envOf('developer'), ctx(), h, 'write')).toEqual({
      token: 'user-token-00000',
      source: 'user',
    });
  });

  it('write without a stored user token → service', async () => {
    const h = await host(true);
    expect((await resolveGitAuth(envOf('developer'), ctx(), h, 'write'))?.source).toBe('service');
  });

  it('write for a business user → service', async () => {
    const h = await host(true);
    await putSecret(db, mk, 'u1', gitSecretName(h.id), 'user-token-00000');
    expect((await resolveGitAuth(envOf('business'), ctx(), h, 'write'))?.source).toBe('service');
  });

  it('write when allowUserTokens is false → service', async () => {
    const h = await host(false);
    await putSecret(db, mk, 'u1', gitSecretName(h.id), 'user-token-00000');
    expect((await resolveGitAuth(envOf('developer'), ctx(), h, 'write'))?.source).toBe('service');
  });

  it('no master key → null', async () => {
    const h = await host(true);
    expect(await resolveGitAuth(envOf('developer'), ctx(false), h, 'write')).toBeNull();
  });
});
