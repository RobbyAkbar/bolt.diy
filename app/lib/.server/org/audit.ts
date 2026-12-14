import type { SessionUser } from './auth';
import { migrate } from '~/lib/.server/db/migrations';
import { getTrustedClientIP } from '~/lib/security';

export type AuditEntry = {
  action: string; // 'domain.verb', e.g. 'user.role_changed'
  targetType?: string;
  targetId?: string;
  projectId?: string;
  detail?: Record<string, unknown>; // never contains secrets or code content
};

export type AuditRow = {
  id: number;
  ts: string;
  actorId: string | null;
  actorName: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  projectId: string | null;
  ip: string | null;

  /** Stored JSON string, left unparsed. */
  detail: string | null;
};

/** Never throws or rejects; failures are only logged (message only, never the entry's detail). */
export async function audit(
  env: { db: D1Database; user: SessionUser | null },
  request: Request | null,
  entry: AuditEntry,
): Promise<void> {
  try {
    await migrate(env.db);

    // No runtime context here: only the operator-configured trusted proxy header can yield an IP, else null.
    const ip = request ? (getTrustedClientIP(request) ?? null) : null;

    await env.db
      .prepare(
        'INSERT INTO audit_log (ts, actor_id, actor_name, action, target_type, target_id, project_id, ip, detail) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(
        new Date().toISOString(),
        env.user?.userId ?? null,
        env.user?.name ?? null,
        entry.action,
        entry.targetType ?? null,
        entry.targetId ?? null,
        entry.projectId ?? null,
        ip,
        entry.detail ? JSON.stringify(entry.detail) : null,
      )
      .run();
  } catch (error) {
    console.error('audit failed:', entry.action, error instanceof Error ? error.message : 'unknown error');
  }
}

export async function listAudit(
  db: D1Database,
  filter: { action?: string; actor?: string; from?: string; to?: string; limit: number; before?: number },
): Promise<AuditRow[]> {
  await migrate(db);

  const where: string[] = [];
  const params: (string | number)[] = [];

  if (filter.action) {
    where.push('action = ?');
    params.push(filter.action);
  }

  if (filter.actor) {
    where.push('(actor_id = ? OR actor_name = ?)');
    params.push(filter.actor, filter.actor);
  }

  if (filter.from) {
    where.push('ts >= ?');
    params.push(filter.from);
  }

  if (filter.to) {
    where.push('ts <= ?');
    params.push(filter.to);
  }

  if (filter.before !== undefined && Number.isFinite(filter.before)) {
    where.push('id < ?');
    params.push(filter.before);
  }

  // Bound the page size: -1 would mean "no limit" in SQLite, NaN can make bind throw.
  const limit = Number.isFinite(filter.limit) ? Math.min(500, Math.max(1, Math.trunc(filter.limit))) : 1;

  const sql =
    'SELECT id, ts, actor_id, actor_name, action, target_type, target_id, project_id, ip, detail FROM audit_log' +
    (where.length ? ` WHERE ${where.join(' AND ')}` : '') +
    ' ORDER BY id DESC LIMIT ?';

  const { results } = await db
    .prepare(sql)
    .bind(...params, limit)
    .all<Record<string, any>>();

  return results.map((r) => ({
    id: r.id,
    ts: r.ts,
    actorId: r.actor_id,
    actorName: r.actor_name,
    action: r.action,
    targetType: r.target_type,
    targetId: r.target_id,
    projectId: r.project_id,
    ip: r.ip,
    detail: r.detail,
  }));
}
