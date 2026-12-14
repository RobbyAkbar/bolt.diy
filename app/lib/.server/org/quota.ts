import type { SessionUser } from './auth';
import { listQuotas } from './llm-store';
import { getMonthlyServerTokens } from '~/lib/.server/usage/store';

export type QuotaVerdict = { ok: true } | { ok: false; scope: 'user' | 'role' | 'global'; limit: number; used: number };

/** Monthly company-key token quota: user row, else role row, then the global row. No row = unlimited; limit 0 blocks. */
export async function checkQuota(
  db: D1Database,
  user: Pick<SessionUser, 'userId' | 'role'>,
  now: Date = new Date(),
): Promise<QuotaVerdict> {
  const quotas = await listQuotas(db);
  const find = (scope: string, id: string) => quotas.find((q) => q.scope === scope && q.scopeId === id);

  const own = find('user', user.userId) ?? find('role', user.role);

  if (own) {
    const used = await getMonthlyServerTokens(db, now, user.userId);

    if (used >= own.tokenLimit) {
      return { ok: false, scope: own.scope, limit: own.tokenLimit, used };
    }
  }

  const global = find('global', '*');

  if (global) {
    const used = await getMonthlyServerTokens(db, now);

    if (used >= global.tokenLimit) {
      return { ok: false, scope: 'global', limit: global.tokenLimit, used };
    }
  }

  return { ok: true };
}
