import type { Lease } from './store';

export const LEASE_TTL_MS = 180_000;
export const LEASE_HEARTBEAT_MS = 60_000;

const iso = (ms: number) => new Date(ms).toISOString();

/** Free, expired or own -> held until now + TTL. Held by someone else or archived -> null. One atomic UPDATE. */
export async function acquireLease(
  db: D1Database,
  projectId: string,
  userId: string,
  now: number,
): Promise<Lease | null> {
  const expiresAt = iso(now + LEASE_TTL_MS);

  const row = await db
    .prepare(
      `UPDATE projects SET lease_user_id = ?1, lease_expires_at = ?2
       WHERE id = ?3 AND archived_at IS NULL
         AND (lease_user_id IS NULL OR lease_user_id = ?1 OR lease_expires_at <= ?4)
       RETURNING lease_user_id`,
    )
    .bind(userId, expiresAt, projectId, iso(now))
    .first<{ lease_user_id: string }>();

  return row ? { userId, expiresAt } : null;
}

/** Extends only while lease_user_id is still userId (even if past expiry); never takes from others or from empty. */
export async function heartbeatLease(
  db: D1Database,
  projectId: string,
  userId: string,
  now: number,
): Promise<Lease | null> {
  const expiresAt = iso(now + LEASE_TTL_MS);

  const row = await db
    .prepare(
      `UPDATE projects SET lease_expires_at = ?1
       WHERE id = ?2 AND lease_user_id = ?3 AND archived_at IS NULL RETURNING lease_user_id`,
    )
    .bind(expiresAt, projectId, userId)
    .first<{ lease_user_id: string }>();

  return row ? { userId, expiresAt } : null;
}

export async function releaseLease(db: D1Database, projectId: string, userId: string): Promise<void> {
  await db
    .prepare('UPDATE projects SET lease_user_id = NULL, lease_expires_at = NULL WHERE id = ? AND lease_user_id = ?')
    .bind(projectId, userId)
    .run();
}

/** previous = the OTHER active holder replaced, else null. */
export async function takeoverLease(
  db: D1Database,
  projectId: string,
  userId: string,
  now: number,
): Promise<{ lease: Lease; previous: string | null }> {
  const cur = await db
    .prepare('SELECT lease_user_id, lease_expires_at FROM projects WHERE id = ?')
    .bind(projectId)
    .first<{ lease_user_id: string | null; lease_expires_at: string | null }>();

  const active = cur?.lease_user_id && cur.lease_expires_at && cur.lease_expires_at > iso(now);
  const previous = active && cur.lease_user_id !== userId ? cur.lease_user_id : null;
  const expiresAt = iso(now + LEASE_TTL_MS);

  await db
    .prepare('UPDATE projects SET lease_user_id = ?, lease_expires_at = ? WHERE id = ? AND archived_at IS NULL')
    .bind(userId, expiresAt, projectId)
    .run();

  return { lease: { userId, expiresAt }, previous };
}
