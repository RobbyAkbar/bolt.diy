import type { GitHostKind } from './hosts/types';
import { migrate } from '~/lib/.server/db/migrations';
import { decryptSecret, encryptSecret, type MasterKey } from '~/lib/.server/settings/crypto';

export type GitHost = {
  id: string;
  kind: GitHostKind;
  name: string;
  baseUrl: string;
  allowUserTokens: boolean;
  defaultNamespace: string | null;
  tokenLast4: string | null;
  tokenUnreadable: boolean;
  updatedAt: number;
};

type Row = {
  id: string;
  kind: GitHostKind;
  name: string | null;
  base_url: string;
  allow_user_tokens: number;
  default_namespace: string | null;
  svc_ciphertext: string;
  svc_iv: string;
  svc_key_fp: string;
  svc_last4: string | null;
  updated_at: number;
};

// ':' is not a valid secret name here.
export const gitSecretName = (hostId: string) => `git.${hostId}`;

const toHost = (r: Row, mk: MasterKey | null): GitHost => ({
  id: r.id,
  kind: r.kind,
  name: r.name ?? '',
  baseUrl: r.base_url,
  allowUserTokens: !!r.allow_user_tokens,
  defaultNamespace: r.default_namespace,
  tokenLast4: r.svc_last4,
  tokenUnreadable: !mk || r.svc_key_fp !== mk.fingerprint,
  updatedAt: r.updated_at,
});

export async function listGitHosts(db: D1Database, mk: MasterKey | null): Promise<GitHost[]> {
  await migrate(db);

  return (await db.prepare('SELECT * FROM git_hosts ORDER BY name, id').all<Row>()).results.map((r) => toHost(r, mk));
}

export async function hasGitHost(db: D1Database): Promise<boolean> {
  await migrate(db);

  return !!(await db.prepare('SELECT 1 AS x FROM git_hosts LIMIT 1').first());
}

export async function getGitHost(db: D1Database, id: string, mk: MasterKey | null): Promise<GitHost | null> {
  await migrate(db);

  const r = await db.prepare('SELECT * FROM git_hosts WHERE id = ?').bind(id).first<Row>();

  return r ? toHost(r, mk) : null;
}

// Same rule as org keys: short values do not expose a last4.
const last4 = (token: string) => (token.length >= 12 ? token.slice(-4) : null);

export async function createGitHost(
  db: D1Database,
  mk: MasterKey,
  input: {
    kind: GitHostKind;
    name: string;
    baseUrl: string;
    allowUserTokens: boolean;
    defaultNamespace: string | null;
    token: string;
  },
): Promise<GitHost> {
  await migrate(db);

  const id = crypto.randomUUID();
  const { ciphertext, iv } = await encryptSecret(mk, 'org', gitSecretName(id), input.token);

  await db
    .prepare(
      'INSERT INTO git_hosts (id, kind, name, base_url, allow_user_tokens, default_namespace, svc_ciphertext, svc_iv, svc_key_fp, svc_last4, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      id,
      input.kind,
      input.name,
      input.baseUrl,
      input.allowUserTokens ? 1 : 0,
      input.defaultNamespace,
      ciphertext,
      iv,
      mk.fingerprint,
      last4(input.token),
      Date.now(),
    )
    .run();

  return (await getGitHost(db, id, mk))!;
}

export async function updateGitHost(
  db: D1Database,
  mk: MasterKey,
  id: string,
  patch: Partial<{
    name: string;
    baseUrl: string;
    allowUserTokens: boolean;
    defaultNamespace: string | null;
    token: string;
  }>,
): Promise<GitHost | null> {
  const current = await getGitHost(db, id, mk);

  if (!current) {
    return null;
  }

  const next = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
  const sets = ['name = ?', 'base_url = ?', 'allow_user_tokens = ?', 'default_namespace = ?', 'updated_at = ?'];
  const binds: unknown[] = [next.name, next.baseUrl, next.allowUserTokens ? 1 : 0, next.defaultNamespace, Date.now()];

  if (patch.token !== undefined) {
    const { ciphertext, iv } = await encryptSecret(mk, 'org', gitSecretName(id), patch.token);
    sets.push('svc_ciphertext = ?', 'svc_iv = ?', 'svc_key_fp = ?', 'svc_last4 = ?');
    binds.push(ciphertext, iv, mk.fingerprint, last4(patch.token));
  }

  await db
    .prepare(`UPDATE git_hosts SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...binds, id)
    .run();

  return getGitHost(db, id, mk);
}

export async function deleteGitHost(db: D1Database, id: string): Promise<'deleted' | 'in-use' | 'missing'> {
  await migrate(db);

  if (!(await db.prepare('SELECT 1 AS x FROM git_hosts WHERE id = ?').bind(id).first())) {
    return 'missing';
  }

  const used = await db
    .prepare(
      'SELECT 1 AS x FROM registered_repos WHERE git_host_id = ? UNION ALL SELECT 1 FROM projects WHERE git_host_id = ? LIMIT 1',
    )
    .bind(id, id)
    .first();

  if (used) {
    return 'in-use';
  }

  await db.prepare('DELETE FROM git_hosts WHERE id = ?').bind(id).run();
  await deleteUserGitTokens(db, id);

  return 'deleted';
}

/** Every user's personal token for the host: it must not follow the host to a new address, nor outlive it. */
export async function deleteUserGitTokens(db: D1Database, hostId: string): Promise<number> {
  const r = await db.prepare('DELETE FROM user_secrets WHERE name = ?').bind(gitSecretName(hostId)).run();

  return r.meta.changes ?? 0;
}

export async function readServiceToken(db: D1Database, mk: MasterKey, id: string): Promise<string | null> {
  await migrate(db);

  const r = await db.prepare('SELECT * FROM git_hosts WHERE id = ?').bind(id).first<Row>();

  if (!r || r.svc_key_fp !== mk.fingerprint) {
    return null;
  }

  return decryptSecret(mk, 'org', gitSecretName(id), { ciphertext: r.svc_ciphertext, iv: r.svc_iv });
}
