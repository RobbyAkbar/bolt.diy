import { migrate } from '~/lib/.server/db/migrations';
import { decryptSecret, encryptSecret, type MasterKey } from '~/lib/.server/settings/crypto';

export type DataLocation = 'local' | 'cloud';
export type Tier = 'A' | 'B' | 'C';
export type OrgProvider = {
  provider: string;
  enabled: boolean;
  baseUrl: string | null;
  dataLocation: DataLocation;
  hasKey: boolean;
  last4: string | null;
  keyUnreadable: boolean;
  updatedAt: string;
};
export type OrgModel = {
  provider: string;
  model: string;
  label: string | null;
  tier: Tier;
  contextWindow: number | null;
  enabled: boolean;
};
export type Quota = { scope: 'user' | 'role' | 'global'; scopeId: string; tokenLimit: number };

type ProviderRow = {
  provider: string;
  enabled: number;
  base_url: string | null;
  data_location: DataLocation;
  ciphertext: string | null;
  iv: string | null;
  key_fp: string | null;
  last4: string | null;
  updated_at: string;
};

const PERIOD = 'month';

async function providerRows(db: D1Database): Promise<ProviderRow[]> {
  await migrate(db);

  return (await db.prepare('SELECT * FROM org_providers ORDER BY provider').all<ProviderRow>()).results;
}

export async function listOrgProviders(db: D1Database, mk: MasterKey | null): Promise<OrgProvider[]> {
  return (await providerRows(db)).map((r) => {
    const hasKey = !!r.ciphertext;

    return {
      provider: r.provider,
      enabled: !!r.enabled,
      baseUrl: r.base_url,
      dataLocation: r.data_location,
      hasKey,
      last4: r.last4,
      keyUnreadable: hasKey && (!mk || r.key_fp !== mk.fingerprint),
      updatedAt: r.updated_at,
    };
  });
}

/** Upsert; the key columns are left untouched. */
export async function putOrgProvider(
  db: D1Database,
  p: Pick<OrgProvider, 'provider' | 'enabled' | 'baseUrl' | 'dataLocation'>,
): Promise<void> {
  await migrate(db);
  await db
    .prepare(
      'INSERT INTO org_providers (provider, enabled, base_url, data_location, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider) DO UPDATE SET enabled = excluded.enabled, base_url = excluded.base_url, data_location = excluded.data_location, updated_at = excluded.updated_at',
    )
    .bind(p.provider, p.enabled ? 1 : 0, p.baseUrl, p.dataLocation, new Date().toISOString())
    .run();
}

export async function setOrgProviderKey(db: D1Database, mk: MasterKey, provider: string, value: string): Promise<void> {
  await migrate(db);

  const { ciphertext, iv } = await encryptSecret(mk, 'org', provider, value);

  // Same rule as putSecret: short values do not expose a last4.
  const res = await db
    .prepare(
      'UPDATE org_providers SET ciphertext = ?, iv = ?, key_fp = ?, last4 = ?, updated_at = ? WHERE provider = ?',
    )
    .bind(
      ciphertext,
      iv,
      mk.fingerprint,
      value.length >= 12 ? value.slice(-4) : null,
      new Date().toISOString(),
      provider,
    )
    .run();

  if (!res.meta.changes) {
    throw new Error(`Unknown org provider: ${provider}`);
  }
}

export async function deleteOrgProviderKey(db: D1Database, provider: string): Promise<void> {
  await migrate(db);
  await db
    .prepare(
      'UPDATE org_providers SET ciphertext = NULL, iv = NULL, key_fp = NULL, last4 = NULL, updated_at = ? WHERE provider = ?',
    )
    .bind(new Date().toISOString(), provider)
    .run();
}

/** Server-side use only: decrypted keys of enabled providers; unreadable keys are skipped. */
export async function readOrgKeys(db: D1Database, mk: MasterKey | null): Promise<Record<string, string>> {
  const out: Record<string, string> = {};

  if (!mk) {
    return out;
  }

  for (const r of await providerRows(db)) {
    if (!r.enabled || !r.ciphertext || !r.iv || r.key_fp !== mk.fingerprint) {
      continue;
    }

    const value = await decryptSecret(mk, 'org', r.provider, { ciphertext: r.ciphertext, iv: r.iv });

    if (value !== null) {
      out[r.provider] = value;
    }
  }

  return out;
}

export async function listOrgModels(db: D1Database): Promise<OrgModel[]> {
  await migrate(db);

  const { results } = await db
    .prepare('SELECT provider, model, label, tier, context_window, enabled FROM org_models ORDER BY provider, model')
    .all<{
      provider: string;
      model: string;
      label: string | null;
      tier: Tier;
      context_window: number | null;
      enabled: number;
    }>();

  return results.map((r) => ({
    provider: r.provider,
    model: r.model,
    label: r.label,
    tier: r.tier,
    contextWindow: r.context_window,
    enabled: !!r.enabled,
  }));
}

export async function putOrgModel(db: D1Database, m: OrgModel): Promise<void> {
  await migrate(db);
  await db
    .prepare(
      'INSERT INTO org_models (provider, model, label, tier, context_window, enabled) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(provider, model) DO UPDATE SET label = excluded.label, tier = excluded.tier, context_window = excluded.context_window, enabled = excluded.enabled',
    )
    .bind(m.provider, m.model, m.label, m.tier, m.contextWindow, m.enabled ? 1 : 0)
    .run();
}

export async function deleteOrgModel(db: D1Database, provider: string, model: string): Promise<void> {
  await migrate(db);
  await db.prepare('DELETE FROM org_models WHERE provider = ? AND model = ?').bind(provider, model).run();
}

export async function listQuotas(db: D1Database): Promise<Quota[]> {
  await migrate(db);

  const { results } = await db
    .prepare('SELECT scope, scope_id, token_limit FROM quotas WHERE period = ? ORDER BY scope, scope_id')
    .bind(PERIOD)
    .all<{ scope: Quota['scope']; scope_id: string; token_limit: number }>();

  return results.map((r) => ({ scope: r.scope, scopeId: r.scope_id, tokenLimit: r.token_limit }));
}

export async function putQuota(db: D1Database, q: Quota): Promise<void> {
  await migrate(db);
  await db
    .prepare(
      'INSERT INTO quotas (scope, scope_id, period, token_limit) VALUES (?, ?, ?, ?) ON CONFLICT(scope, scope_id, period) DO UPDATE SET token_limit = excluded.token_limit',
    )
    .bind(q.scope, q.scopeId, PERIOD, q.tokenLimit)
    .run();
}

export async function deleteQuota(db: D1Database, scope: Quota['scope'], scopeId: string): Promise<void> {
  await migrate(db);
  await db
    .prepare('DELETE FROM quotas WHERE scope = ? AND scope_id = ? AND period = ?')
    .bind(scope, scopeId, PERIOD)
    .run();
}
