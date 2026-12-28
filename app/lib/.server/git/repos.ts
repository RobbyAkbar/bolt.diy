import { migrate } from '~/lib/.server/db/migrations';

export type RegisteredRepo = {
  id: string;
  name: string;
  description: string | null;
  gitHostId: string;
  repoPath: string;
  baseBranch: string;
  audience: 'business' | 'developer' | 'all';
  status: 'draft' | 'active' | 'hidden';
  onboardedBy: string | null;
  updatedAt: number;
};

type Row = {
  id: string;
  name: string | null;
  description: string | null;
  git_host_id: string;
  repo_path: string;
  base_branch: string;
  audience: RegisteredRepo['audience'];
  status: RegisteredRepo['status'];
  onboarded_by: string | null;
  updated_at: number;
};

const toRepo = (r: Row): RegisteredRepo => ({
  id: r.id,
  name: r.name ?? '',
  description: r.description,
  gitHostId: r.git_host_id,
  repoPath: r.repo_path,
  baseBranch: r.base_branch,
  audience: r.audience,
  status: r.status,
  onboardedBy: r.onboarded_by,
  updatedAt: r.updated_at,
});

export async function listRegisteredRepos(db: D1Database): Promise<RegisteredRepo[]> {
  await migrate(db);

  return (await db.prepare('SELECT * FROM registered_repos ORDER BY name, id').all<Row>()).results.map(toRepo);
}

export async function getRegisteredRepo(db: D1Database, id: string): Promise<RegisteredRepo | null> {
  await migrate(db);

  const r = await db.prepare('SELECT * FROM registered_repos WHERE id = ?').bind(id).first<Row>();

  return r ? toRepo(r) : null;
}

export async function createRegisteredRepo(
  db: D1Database,
  input: Omit<RegisteredRepo, 'id' | 'status' | 'onboardedBy' | 'updatedAt'>,
  userId: string,
): Promise<RegisteredRepo | 'duplicate'> {
  await migrate(db);

  const id = crypto.randomUUID();

  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO registered_repos
         (id, name, description, git_host_id, repo_path, base_branch, audience, status, onboarded_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
    )
    .bind(
      id,
      input.name,
      input.description,
      input.gitHostId,
      input.repoPath,
      input.baseBranch,
      input.audience,
      userId,
      Date.now(),
    )
    .run();

  return res.meta.changes > 0 ? (await getRegisteredRepo(db, id))! : 'duplicate';
}

export async function updateRegisteredRepo(
  db: D1Database,
  id: string,
  patch: Partial<Pick<RegisteredRepo, 'name' | 'description' | 'audience' | 'status'>>,
): Promise<RegisteredRepo | null> {
  await migrate(db);

  const sets = ['updated_at = ?'];
  const binds: (string | number | null)[] = [Date.now()];

  for (const k of ['name', 'description', 'audience', 'status'] as const) {
    if (patch[k] !== undefined) {
      sets.push(`${k} = ?`);
      binds.push(patch[k]);
    }
  }

  await db
    .prepare(`UPDATE registered_repos SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...binds, id)
    .run();

  return getRegisteredRepo(db, id);
}

export async function deleteRegisteredRepo(db: D1Database, id: string): Promise<'deleted' | 'in-use' | 'missing'> {
  await migrate(db);

  if (!(await getRegisteredRepo(db, id))) {
    return 'missing';
  }

  if (await db.prepare('SELECT 1 AS x FROM projects WHERE registered_repo_id = ? LIMIT 1').bind(id).first()) {
    return 'in-use';
  }

  await db.prepare('DELETE FROM registered_repos WHERE id = ?').bind(id).run();

  return 'deleted';
}
