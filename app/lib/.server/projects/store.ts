import { CAN } from './access';
import { randomSandboxId, slugify, uniqueSlug, UNTITLED } from './ids';
import { migrate } from '~/lib/.server/db/migrations';
import { matchesAdminUsers, type Role } from '~/lib/.server/org/auth';
import { readEnv, type UsageContext } from '~/lib/.server/usage/identity';

export type ProjectRole = 'owner' | 'editor' | 'reviewer' | 'viewer';

export type Project = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  kind: 'new' | 'existing';
  ownerId: string;
  sandboxId: string;
  blobPrefix: string;
  leaseUserId: string | null;
  leaseExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  registeredRepoId: string | null;
  gitHostId: string | null;
  repoPath: string | null;
  baseBranch: string | null;
  workBranch: string | null;
  cycle: number;
  prId: string | null;
  prUrl: string | null;
  prState: 'open' | 'merged' | 'closed' | null;
  templateId: string | null;
  templateSha: string | null;
};

export type Member = {
  userId: string;
  role: ProjectRole;
  name: string;
  email: string | null;
  globalRole: Role;
  addedAt: string;
};

export type Lease = { userId: string; expiresAt: string };

type ProjectRow = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  kind: string;
  owner_id: string;
  sandbox_id: string;
  blob_prefix: string;
  lease_user_id: string | null;
  lease_expires_at: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  registered_repo_id: string | null;
  git_host_id: string | null;
  repo_path: string | null;
  base_branch: string | null;
  work_branch: string | null;
  cycle: number | null;
  pr_id: string | null;
  pr_url: string | null;
  pr_state: string | null;
  template_id: string | null;
  template_sha: string | null;
};

const toProject = (r: ProjectRow): Project => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  description: r.description,
  kind: r.kind === 'existing' ? 'existing' : 'new',
  ownerId: r.owner_id,
  sandboxId: r.sandbox_id,
  blobPrefix: r.blob_prefix,
  leaseUserId: r.lease_user_id,
  leaseExpiresAt: r.lease_expires_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  archivedAt: r.archived_at,
  registeredRepoId: r.registered_repo_id,
  gitHostId: r.git_host_id,
  repoPath: r.repo_path,
  baseBranch: r.base_branch,
  workBranch: r.work_branch,
  cycle: r.cycle ?? 0,
  prId: r.pr_id,
  prUrl: r.pr_url,
  prState: r.pr_state === 'open' || r.pr_state === 'merged' || r.pr_state === 'closed' ? r.pr_state : null,
  templateId: r.template_id,
  templateSha: r.template_sha,
});

export function activeLease(p: Pick<Project, 'leaseUserId' | 'leaseExpiresAt'>, now: number): Lease | null {
  // A malformed expiry (NaN) counts as expired.
  if (!p.leaseUserId || !p.leaseExpiresAt || !(Date.parse(p.leaseExpiresAt) > now)) {
    return null;
  }

  return { userId: p.leaseUserId, expiresAt: p.leaseExpiresAt };
}

/**
 * users.role is the role BEFORE the ADMIN_USERS override (an env var, not a stored fact). Without `admin`
 * the stored role is returned as is; with it, a user matching ADMIN_USERS is `admin`.
 */
export async function effectiveGlobalRole(
  db: D1Database,
  userId: string,
  stored: Role,
  email: string | null,
  admin?: UsageContext,
): Promise<Role> {
  if (!admin || stored === 'admin') {
    return stored;
  }

  const provider = readEnv(admin, 'AUTH_PROVIDER')?.trim().toLowerCase() || 'basic';

  const identity = await db
    .prepare('SELECT subject FROM user_identities WHERE provider = ? AND user_id = ?')
    .bind(provider, userId)
    .first<{ subject: string }>();

  return identity && matchesAdminUsers(admin, identity.subject, email) ? 'admin' : stored;
}

export async function createProject(
  db: D1Database,
  input: {
    name: string;
    ownerId: string;
    description?: string;
    kind?: 'new' | 'existing';
    repo?: { id: string; gitHostId: string; repoPath: string; baseBranch: string };
  },
): Promise<Project> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const slug = await uniqueSlug(db, slugify(input.name, id.slice(0, 6)));

  await db.batch([
    db
      .prepare(
        `INSERT INTO projects (id, slug, name, description, kind, owner_id, sandbox_id, blob_prefix, created_at, updated_at,
           registered_repo_id, git_host_id, repo_path, base_branch)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        slug,
        input.name,
        input.description ?? null,
        input.kind ?? 'new',
        input.ownerId,
        randomSandboxId(),
        `p/${id}`,
        now,
        now,
        input.repo?.id ?? null,
        input.repo?.gitHostId ?? null,
        input.repo?.repoPath ?? null,
        input.repo?.baseBranch ?? null,
      ),
    db
      .prepare(
        "INSERT INTO project_members (project_id, user_id, role, added_by, added_at) VALUES (?, ?, 'owner', ?, ?)",
      )
      .bind(id, input.ownerId, input.ownerId, now),
  ]);

  return (await getProject(db, id))!;
}

export async function getProject(db: D1Database, id: string): Promise<Project | null> {
  const row = await db.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first<ProjectRow>();

  return row ? toProject(row) : null;
}

export async function getProjectBySandbox(db: D1Database, sandboxId: string): Promise<Project | null> {
  const row = await db.prepare('SELECT * FROM projects WHERE sandbox_id = ?').bind(sandboxId).first<ProjectRow>();

  return row ? toProject(row) : null;
}

export async function updateProject(
  db: D1Database,
  id: string,
  patch: { name?: string; description?: string; archived?: boolean },
): Promise<Project | null> {
  const now = new Date().toISOString();
  const sets: string[] = ['updated_at = ?'];
  const values: (string | null)[] = [now];

  if (patch.name !== undefined) {
    sets.push('name = ?');
    values.push(patch.name);
  }

  if (patch.description !== undefined) {
    sets.push('description = ?');
    values.push(patch.description);
  }

  if (patch.archived !== undefined) {
    sets.push('archived_at = ?');
    values.push(patch.archived ? now : null);

    if (patch.archived) {
      sets.push('lease_user_id = NULL', 'lease_expires_at = NULL');
    }
  }

  await db
    .prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...values, id)
    .run();

  return getProject(db, id);
}

const GIT_COLUMNS = { workBranch: 'work_branch', cycle: 'cycle', prId: 'pr_id', prUrl: 'pr_url', prState: 'pr_state' };

export async function updateProjectGit(
  db: D1Database,
  id: string,
  patch: Partial<Pick<Project, 'workBranch' | 'cycle' | 'prId' | 'prUrl' | 'prState'>>,
): Promise<void> {
  const sets: string[] = ['updated_at = ?'];
  const values: (string | number | null)[] = [new Date().toISOString()];

  for (const [key, column] of Object.entries(GIT_COLUMNS)) {
    const v = patch[key as keyof typeof patch];

    if (v !== undefined) {
      sets.push(`${column} = ?`);
      values.push(v);
    }
  }

  await db
    .prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...values, id)
    .run();
}

/** false when the project already has a template: the first claim wins. */
export async function claimTemplate(db: D1Database, projectId: string, templateId: string): Promise<boolean> {
  await migrate(db);

  const res = await db
    .prepare('UPDATE projects SET template_id = ? WHERE id = ? AND template_id IS NULL')
    .bind(templateId, projectId)
    .run();

  return res.meta.changes > 0;
}

/** Undoes a claim that never got applied. */
export async function releaseTemplate(db: D1Database, projectId: string): Promise<void> {
  await migrate(db);
  await db
    .prepare('UPDATE projects SET template_id = NULL WHERE id = ? AND template_sha IS NULL')
    .bind(projectId)
    .run();
}

export async function markTemplateApplied(
  db: D1Database,
  projectId: string,
  templateId: string,
  sha: string,
): Promise<boolean> {
  await migrate(db);

  const res = await db
    .prepare('UPDATE projects SET template_sha = ? WHERE id = ? AND template_id = ? AND template_sha IS NULL')
    .bind(sha, projectId, templateId)
    .run();

  return res.meta.changes > 0;
}

/** Replaces the default name once (first chat title); the slug follows. Later calls are no-ops. */
export async function adoptProjectName(db: D1Database, id: string, name: string): Promise<void> {
  const slug = await uniqueSlug(db, slugify(name, id.slice(0, 6)));

  await db
    .prepare('UPDATE projects SET name = ?, slug = ?, updated_at = ? WHERE id = ? AND name = ?')
    .bind(name, slug, new Date().toISOString(), id, UNTITLED)
    .run();
}

export async function listMembers(db: D1Database, projectId: string, admin?: UsageContext): Promise<Member[]> {
  const { results } = await db
    .prepare(
      `SELECT m.user_id, m.role, m.added_at, COALESCE(u.display_name, u.id) AS name, u.email, u.role AS global_role
       FROM project_members m JOIN users u ON u.id = m.user_id
       WHERE m.project_id = ? ORDER BY m.added_at, m.user_id`,
    )
    .bind(projectId)
    .all<{
      user_id: string;
      role: string;
      added_at: string;
      name: string;
      email: string | null;
      global_role: string;
    }>();

  return Promise.all(
    results.map(async (r) => ({
      userId: r.user_id,
      role: r.role as ProjectRole,
      name: r.name,
      email: r.email,
      globalRole: await effectiveGlobalRole(db, r.user_id, r.global_role as Role, r.email, admin),
      addedAt: r.added_at,
    })),
  );
}

// Checked inside the changing statement itself, so two owners demoting or removing each other cannot both succeed.
const ANOTHER_OWNER = "(SELECT COUNT(*) FROM project_members WHERE project_id = ?1 AND role = 'owner') > 1";

/** A member left without a role that may hold the workspace loses it at once, instead of blocking others until expiry. */
const dropLease = (db: D1Database, projectId: string, userId: string) =>
  db
    .prepare(
      `UPDATE projects SET lease_user_id = NULL, lease_expires_at = NULL
       WHERE id = ?1 AND lease_user_id = ?2 AND NOT EXISTS (
         SELECT 1 FROM project_members WHERE project_id = ?1 AND user_id = ?2
           AND role IN (${CAN.lease.map((_, index) => `?${index + 3}`).join(', ')}))`,
    )
    .bind(projectId, userId, ...CAN.lease);

export async function setMember(
  db: D1Database,
  projectId: string,
  userId: string,
  role: ProjectRole,
  addedBy: string,
  admin?: UsageContext,
): Promise<'ok' | 'unknown_user' | 'business_reviewer' | 'last_owner'> {
  const user = await loadUser(db, userId, admin);

  if (!user) {
    return 'unknown_user';
  }

  if (role === 'reviewer' && user.role === 'business') {
    return 'business_reviewer';
  }

  const [changed] = await db.batch([
    db
      .prepare(
        `INSERT INTO project_members (project_id, user_id, role, added_by, added_at) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (project_id, user_id) DO UPDATE SET role = excluded.role
         WHERE project_members.role <> 'owner' OR excluded.role = 'owner' OR ${ANOTHER_OWNER}`,
      )
      .bind(projectId, userId, role, addedBy, new Date().toISOString()),
    dropLease(db, projectId, userId),
  ]);

  return changed.meta.changes > 0 ? 'ok' : 'last_owner';
}

export async function removeMember(
  db: D1Database,
  projectId: string,
  userId: string,
): Promise<'ok' | 'not_member' | 'last_owner'> {
  const current = await db
    .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?')
    .bind(projectId, userId)
    .first<{ role: string }>();

  if (!current) {
    return 'not_member';
  }

  const [deleted] = await db.batch([
    db
      .prepare(
        `DELETE FROM project_members WHERE project_id = ?1 AND user_id = ?2 AND (role <> 'owner' OR ${ANOTHER_OWNER})`,
      )
      .bind(projectId, userId),
    dropLease(db, projectId, userId),
  ]);

  if (deleted.meta.changes > 0) {
    return 'ok';
  }

  return current.role === 'owner' ? 'last_owner' : 'not_member';
}

export async function searchUsers(
  db: D1Database,
  projectId: string,
  q: string,
  admin?: UsageContext,
): Promise<{ userId: string; name: string; email: string | null; globalRole: Role }[]> {
  const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;

  const { results } = await db
    .prepare(
      `SELECT u.id, COALESCE(u.display_name, u.id) AS name, u.email, u.role
       FROM users u
       WHERE u.status = 'active'
         AND (u.display_name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\' OR u.id = ?)
         AND u.id NOT IN (SELECT user_id FROM project_members WHERE project_id = ?)
       ORDER BY name LIMIT 10`,
    )
    .bind(like, like, q, projectId)
    .all<{ id: string; name: string; email: string | null; role: string }>();

  return Promise.all(
    results.map(async (r) => ({
      userId: r.id,
      name: r.name,
      email: r.email,
      globalRole: await effectiveGlobalRole(db, r.id, r.role as Role, r.email, admin),
    })),
  );
}

export async function loadUser(
  db: D1Database,
  userId: string,
  admin?: UsageContext,
): Promise<{ userId: string; role: Role; status: 'active' | 'disabled'; name: string; email: string | null } | null> {
  const row = await db
    .prepare('SELECT id, role, status, email, COALESCE(display_name, id) AS name FROM users WHERE id = ?')
    .bind(userId)
    .first<{ id: string; role: string; status: string; email: string | null; name: string }>();

  return row
    ? {
        userId: row.id,
        role: await effectiveGlobalRole(db, row.id, row.role as Role, row.email, admin),
        status: row.status === 'disabled' ? 'disabled' : 'active',
        name: row.name,
        email: row.email,
      }
    : null;
}
