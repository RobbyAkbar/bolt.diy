import { gitSecretName, readServiceToken, type GitHost } from './store';
import type { OrgEnv } from '~/lib/.server/org/auth';
import { decryptSecret, loadMasterKey } from '~/lib/.server/settings/crypto';
import type { UsageContext } from '~/lib/.server/usage/identity';

export type GitAuth = { token: string; source: 'user' | 'service' };

/**
 * 'read' (clone, fetch, host reads): always the service token.
 * 'write' (push, merge request): the user's own token when the host allows user tokens, the user's role is not
 * `business` and one is stored and readable; otherwise the service token.
 * null: no master key, or the token that should be used cannot be decrypted.
 */
export async function resolveGitAuth(
  env: OrgEnv,
  context: UsageContext,
  host: GitHost,
  purpose: 'read' | 'write',
): Promise<GitAuth | null> {
  const mk = await loadMasterKey(context);

  if (!mk) {
    return null;
  }

  if (purpose === 'write' && host.allowUserTokens && env.user.role !== 'business') {
    const name = gitSecretName(host.id);

    const row = await env.db
      .prepare('SELECT ciphertext, iv FROM user_secrets WHERE user_id = ? AND name = ? AND key_fp = ?')
      .bind(env.userId, name, mk.fingerprint)
      .first<{ ciphertext: string; iv: string }>();

    const token = row ? await decryptSecret(mk, env.userId, name, row) : null;

    if (token) {
      return { token, source: 'user' };
    }
  }

  const token = await readServiceToken(env.db, mk, host.id);

  return token ? { token, source: 'service' } : null;
}
