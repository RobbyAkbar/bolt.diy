import { legacySandboxId, randomSandboxId, slugify, uniqueSlug, UNTITLED } from './ids';
import { addColumnIfMissing } from '~/lib/.server/db/migrations';

const DDL = [
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT,
    kind TEXT NOT NULL,
    owner_id TEXT NOT NULL, template_id TEXT, registered_repo_id TEXT,
    git_host_id TEXT, repo_path TEXT, base_branch TEXT, work_branch TEXT,
    sandbox_id TEXT NOT NULL UNIQUE, blob_prefix TEXT NOT NULL,
    lease_user_id TEXT, lease_expires_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS project_members (
    project_id TEXT NOT NULL, user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    added_by TEXT, added_at TEXT NOT NULL, PRIMARY KEY (project_id, user_id))`,
];

type LegacyChat = {
  id: string;
  user_id: string;
  description: string | null;
  metadata: string | null;
  timestamp: string | null;
  updated_at: string | null;
};

function runtimeKeyOf(metadata: string | null): string | undefined {
  try {
    const key = metadata ? JSON.parse(metadata)?.runtimeKey : undefined;

    return typeof key === 'string' && key ? key : undefined;
  } catch {
    return undefined;
  }
}

/** Migration 3: projects + members + chats.project_id, then one single-thread project per legacy chat. Idempotent. */
export async function migrateProjects(db: D1Database): Promise<void> {
  for (const sql of DDL) {
    await db.prepare(sql).run();
  }

  await addColumnIfMissing(db, 'chats', 'project_id', 'TEXT');
  await db.prepare('CREATE INDEX IF NOT EXISTS chats_project ON chats(project_id, updated_at)').run();
  await db.prepare('CREATE INDEX IF NOT EXISTS project_members_user ON project_members(user_id)').run();

  const now = new Date().toISOString();

  // A chat with no owner (NULL or no users row) cannot own a project: it stays without one instead of aborting the run.
  const { results: chats } = await db
    .prepare(
      `SELECT id, user_id, description, metadata, timestamp, updated_at FROM chats
       WHERE project_id IS NULL AND user_id IN (SELECT id FROM users) ORDER BY timestamp, id`,
    )
    .all<LegacyChat>();

  for (const chat of chats) {
    const key = runtimeKeyOf(chat.metadata);

    const identity = key
      ? await db
          .prepare("SELECT subject FROM user_identities WHERE provider = 'basic' AND user_id = ?")
          .bind(chat.user_id)
          .first<{ subject: string }>()
      : null;

    const sandboxId = identity && key ? await legacySandboxId(identity.subject, key) : randomSandboxId();

    const shared = identity
      ? await db.prepare('SELECT id FROM projects WHERE sandbox_id = ?').bind(sandboxId).first<{ id: string }>()
      : null;

    const projectId = shared?.id ?? chat.id;

    if (!shared) {
      const exists = await db.prepare('SELECT 1 AS x FROM projects WHERE id = ?').bind(chat.id).first();

      if (!exists) {
        await db
          .prepare(
            `INSERT INTO projects (id, slug, name, kind, owner_id, sandbox_id, blob_prefix, created_at, updated_at)
             VALUES (?, ?, ?, 'new', ?, ?, ?, ?, ?)`,
          )
          .bind(
            chat.id,
            await uniqueSlug(db, slugify(chat.description ?? '', chat.id.slice(0, 8))),
            chat.description?.trim() || UNTITLED,
            chat.user_id,
            sandboxId,
            `u/${chat.user_id}/${chat.id}`,
            chat.timestamp ?? now,
            chat.updated_at ?? now,
          )
          .run();
      }
    }

    await db
      .prepare(
        "INSERT OR IGNORE INTO project_members (project_id, user_id, role, added_by, added_at) VALUES (?, ?, 'owner', NULL, ?)",
      )
      .bind(projectId, chat.user_id, now)
      .run();
    await db.prepare('UPDATE chats SET project_id = ? WHERE id = ?').bind(projectId, chat.id).run();
  }
}
