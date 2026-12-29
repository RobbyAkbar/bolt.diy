import { migrate } from '~/lib/.server/db/migrations';
import type { Role } from '~/lib/.server/org/auth';
import type { TemplateManifest } from '~/lib/common/template-manifest';

export type Template = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  whenToUse: string | null;
  stackTags: string[];
  icon: string | null;
  gitHostId: string | null; // null = built-in
  repoPath: string | null;
  ref: string | null;
  subdir: string;
  audience: 'business' | 'developer' | 'all';
  status: 'active' | 'hidden';
  manifest: TemplateManifest | null;
  syncedSha: string | null;
  updatedBy: string | null;
  updatedAt: number;
};

export type TemplateInput = Pick<
  Template,
  'slug' | 'name' | 'description' | 'whenToUse' | 'stackTags' | 'gitHostId' | 'repoPath' | 'ref' | 'subdir' | 'audience'
>;

type Row = {
  id: string;
  slug: string;
  name: string | null;
  description: string | null;
  when_to_use: string | null;
  stack_tags: string | null;
  icon: string | null;
  git_host_id: string | null;
  repo_path: string | null;
  ref: string | null;
  subdir: string | null;
  audience: Template['audience'];
  status: Template['status'];
  manifest: string | null;
  synced_sha: string | null;
  updated_by: string | null;
  updated_at: number;
};

function parseJson<T>(text: string | null, fallback: T): T {
  try {
    return text ? (JSON.parse(text) as T) : fallback;
  } catch {
    return fallback;
  }
}

const toTemplate = (r: Row): Template => ({
  id: r.id,
  slug: r.slug,
  name: r.name ?? '',
  description: r.description,
  whenToUse: r.when_to_use,
  stackTags: parseJson<string[]>(r.stack_tags, []),
  icon: r.icon,
  gitHostId: r.git_host_id,
  repoPath: r.repo_path,
  ref: r.ref,
  subdir: r.subdir ?? '',
  audience: r.audience,
  status: r.status,
  manifest: parseJson<TemplateManifest | null>(r.manifest, null),
  syncedSha: r.synced_sha,
  updatedBy: r.updated_by,
  updatedAt: r.updated_at,
});

export async function listTemplates(db: D1Database): Promise<Template[]> {
  await migrate(db);

  return (await db.prepare('SELECT * FROM templates ORDER BY name, id').all<Row>()).results.map(toTemplate);
}

export async function getTemplate(db: D1Database, id: string): Promise<Template | null> {
  await migrate(db);

  const r = await db.prepare('SELECT * FROM templates WHERE id = ?').bind(id).first<Row>();

  return r ? toTemplate(r) : null;
}

export async function createTemplate(
  db: D1Database,
  input: TemplateInput,
  userId: string,
): Promise<Template | 'duplicate'> {
  await migrate(db);

  const id = crypto.randomUUID();

  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO templates
         (id, slug, name, description, when_to_use, stack_tags, git_host_id, repo_path, ref, subdir, audience, status,
          updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'hidden', ?, ?)`,
    )
    .bind(
      id,
      input.slug,
      input.name,
      input.description,
      input.whenToUse,
      JSON.stringify(input.stackTags),
      input.gitHostId,
      input.repoPath,
      input.ref,
      input.subdir,
      input.audience,
      userId,
      Date.now(),
    )
    .run();

  return res.meta.changes > 0 ? (await getTemplate(db, id))! : 'duplicate';
}

const PATCH_COLUMNS = {
  name: 'name',
  description: 'description',
  whenToUse: 'when_to_use',
  stackTags: 'stack_tags',
  audience: 'audience',
  status: 'status',
  ref: 'ref',
  subdir: 'subdir',
} as const;

/** A new ref or subdir points at other content, so the sync is dropped and the template hidden. */
export async function updateTemplate(
  db: D1Database,
  id: string,
  patch: Partial<Pick<Template, keyof typeof PATCH_COLUMNS>>,
  userId: string,
): Promise<Template | null | 'not-synced'> {
  const current = await getTemplate(db, id);

  if (!current) {
    return null;
  }

  const moved =
    (patch.ref !== undefined && patch.ref !== current.ref) ||
    (patch.subdir !== undefined && patch.subdir !== current.subdir);

  if (patch.status === 'active' && (moved || !current.syncedSha)) {
    return 'not-synced';
  }

  const sets = ['updated_by = ?', 'updated_at = ?'];
  const binds: (string | number | null)[] = [userId, Date.now()];

  for (const [key, column] of Object.entries(PATCH_COLUMNS)) {
    const v = patch[key as keyof typeof PATCH_COLUMNS];

    // `moved` sets status itself below.
    if (v !== undefined && !(moved && key === 'status')) {
      sets.push(`${column} = ?`);
      binds.push(Array.isArray(v) ? JSON.stringify(v) : v);
    }
  }

  if (moved) {
    sets.push('manifest = NULL', 'synced_sha = NULL', "status = 'hidden'");
  }

  await db
    .prepare(`UPDATE templates SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...binds, id)
    .run();

  return getTemplate(db, id);
}

export async function saveSync(
  db: D1Database,
  id: string,
  sync: {
    manifest: TemplateManifest;
    sha: string;
    name?: string;
    description?: string;
    whenToUse?: string;
    expect?: { ref: string | null; subdir: string };
  },
  userId: string,
): Promise<Template | null> {
  await migrate(db);

  // `expect`: a sync in flight must not land an old manifest on a ref or subdir changed meanwhile.
  const res = await db
    .prepare(
      `UPDATE templates SET manifest = ?, synced_sha = ?, name = COALESCE(?, name), description = COALESCE(?, description), when_to_use = COALESCE(?, when_to_use),
         updated_by = ?, updated_at = ? WHERE id = ?${sync.expect ? ' AND ref IS ? AND subdir = ?' : ''}`,
    )
    .bind(
      JSON.stringify(sync.manifest),
      sync.sha,
      sync.name ?? null,
      sync.description ?? null,
      sync.whenToUse ?? null,
      userId,
      Date.now(),
      id,
      ...(sync.expect ? [sync.expect.ref, sync.expect.subdir] : []),
    )
    .run();

  return res.meta.changes > 0 ? getTemplate(db, id) : null;
}

export async function deleteTemplate(db: D1Database, id: string): Promise<'deleted' | 'in-use' | 'missing'> {
  if (!(await getTemplate(db, id))) {
    return 'missing';
  }

  if (await db.prepare('SELECT 1 AS x FROM projects WHERE template_id = ? LIMIT 1').bind(id).first()) {
    return 'in-use';
  }

  await db.prepare('DELETE FROM templates WHERE id = ?').bind(id).run();

  return 'deleted';
}

/** Active, synced, and for this role: admin sees all; developer sees `developer` and `all`; business sees `business` and `all`. */
export function inCatalog(t: Template, role: Role): boolean {
  return (
    t.status === 'active' && t.syncedSha !== null && (role === 'admin' || t.audience === 'all' || t.audience === role)
  );
}
