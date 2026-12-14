import type { Role } from './auth';
import { migrate } from '~/lib/.server/db/migrations';

export type UserRow = {
  id: string;
  subject: string;
  name: string;
  email: string | null;
  role: Role;
  roleSource: 'default' | 'group' | 'manual';
  status: 'active' | 'disabled';
  lastSeenAt: string | null;
};

export async function listUsers(db: D1Database): Promise<UserRow[]> {
  await migrate(db);

  const { results } = await db
    .prepare(
      `SELECT u.id, u.display_name, u.email, u.role, u.role_source, u.status, u.last_seen_at,
        (SELECT MIN(subject) FROM user_identities i WHERE i.user_id = u.id) AS subject
      FROM users u`,
    )
    .all<Record<string, any>>();

  return results
    .map((r) => ({
      id: r.id,
      subject: r.subject ?? '',
      name: r.display_name || r.subject || r.id,
      email: r.email ?? null,
      role: r.role,
      roleSource: r.role_source,
      status: r.status,
      lastSeenAt: r.last_seen_at ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id));
}

/** `role` null = back to automatic (role 'business' + role_source 'default'; recomputed on the user's next request). null result = unknown id. */
export async function setUserRole(
  db: D1Database,
  id: string,
  role: Role | null,
): Promise<{ from: Role; to: Role | null } | null> {
  await migrate(db);

  const row = await db.prepare('SELECT role FROM users WHERE id = ?').bind(id).first<{ role: Role }>();

  if (!row) {
    return null;
  }

  await db
    .prepare('UPDATE users SET role = ?, role_source = ? WHERE id = ?')
    .bind(role ?? 'business', role ? 'manual' : 'default', id)
    .run();

  return { from: row.role, to: role };
}

export async function setUserStatus(db: D1Database, id: string, status: 'active' | 'disabled'): Promise<boolean> {
  await migrate(db);

  const res = await db.prepare('UPDATE users SET status = ? WHERE id = ?').bind(status, id).run();

  return res.meta.changes === 1;
}

export async function listRoleMappings(db: D1Database): Promise<{ group: string; role: Role }[]> {
  await migrate(db);

  const { results } = await db
    .prepare('SELECT grp, role FROM role_mappings ORDER BY grp')
    .all<{ grp: string; role: Role }>();

  return results.map((r) => ({ group: r.grp, role: r.role }));
}

/** Delete-then-insert in one D1 batch (a transaction): a failure leaves the old list intact. */
export async function replaceRoleMappings(db: D1Database, mappings: { group: string; role: Role }[]): Promise<void> {
  await migrate(db);
  await db.batch([
    db.prepare('DELETE FROM role_mappings'),
    ...mappings.map((m) => db.prepare('INSERT INTO role_mappings (grp, role) VALUES (?, ?)').bind(m.group, m.role)),
  ]);
}
