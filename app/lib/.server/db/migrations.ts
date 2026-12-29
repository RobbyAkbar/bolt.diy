import { migrateProjects } from '~/lib/.server/projects/migration';

export type Migration = { version: number; name: string; up: (db: D1Database) => Promise<void> };

const migrated = new WeakMap<D1Database, Promise<void>>();

/** `table`, `column` and `definition` must be constants, never user input. Returns true if the column was added. */
export async function addColumnIfMissing(
  db: D1Database,
  table: string,
  column: string,
  definition: string,
): Promise<boolean> {
  // CREATE TABLE IF NOT EXISTS never alters a table that predates the column.
  const { results } = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();

  if (results.some((c) => c.name === column)) {
    return false;
  }

  try {
    await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
  } catch (error) {
    // A concurrent cold instance may have added the column between our check and the ALTER.
    if (error instanceof Error && /duplicate column name/i.test(error.message)) {
      return false;
    }

    throw error;
  }

  return true;
}

const GIT_DDL = [
  `CREATE TABLE IF NOT EXISTS git_hosts (id TEXT PRIMARY KEY, kind TEXT NOT NULL,
    name TEXT, base_url TEXT NOT NULL, allow_user_tokens INTEGER NOT NULL DEFAULT 1, default_namespace TEXT,
    svc_ciphertext TEXT NOT NULL, svc_iv TEXT NOT NULL, svc_key_fp TEXT NOT NULL, updated_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS registered_repos (id TEXT PRIMARY KEY, name TEXT, description TEXT, git_host_id TEXT NOT NULL,
    repo_path TEXT NOT NULL, base_branch TEXT NOT NULL, audience TEXT NOT NULL, status TEXT NOT NULL,
    onboarded_by TEXT, updated_at INTEGER, UNIQUE (git_host_id, repo_path))`,
];

const TEMPLATES_DDL = `CREATE TABLE IF NOT EXISTS templates (id TEXT PRIMARY KEY, slug TEXT UNIQUE, name TEXT,
  description TEXT, when_to_use TEXT, stack_tags TEXT, icon TEXT, git_host_id TEXT, repo_path TEXT, ref TEXT, subdir TEXT,
  audience TEXT NOT NULL, status TEXT NOT NULL, manifest TEXT, synced_sha TEXT, updated_by TEXT, updated_at INTEGER)`;

const BASELINE = [
  'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, created_at TEXT)',
  'CREATE TABLE IF NOT EXISTS user_identities (provider TEXT, subject TEXT, user_id TEXT, PRIMARY KEY (provider, subject))',
  'CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, user_id TEXT, url_id TEXT, description TEXT, metadata TEXT, messages TEXT, timestamp TEXT, revision INTEGER, import_key TEXT, updated_at TEXT)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_chats_user_url ON chats(user_id, url_id)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_chats_user_import ON chats(user_id, import_key)',
  'CREATE INDEX IF NOT EXISTS idx_chats_user_updated ON chats(user_id, updated_at)',
  'CREATE TABLE IF NOT EXISTS user_settings (user_id TEXT PRIMARY KEY, settings TEXT, updated_at TEXT)',
  'CREATE TABLE IF NOT EXISTS user_secrets (user_id TEXT, name TEXT, ciphertext TEXT, iv TEXT, key_version INTEGER, key_fp TEXT, last4 TEXT, updated_at TEXT, PRIMARY KEY (user_id, name))',
  'CREATE TABLE IF NOT EXISTS usage (id INTEGER PRIMARY KEY, ts TEXT NOT NULL, user TEXT NOT NULL, endpoint TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL, key_source TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS idx_usage_user_ts ON usage(user, ts)',
];

const ORG_DDL = [
  'CREATE TABLE IF NOT EXISTS role_mappings (grp TEXT PRIMARY KEY, role TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS org_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, actor_id TEXT, actor_name TEXT, action TEXT NOT NULL, target_type TEXT, target_id TEXT, project_id TEXT, ip TEXT, detail TEXT)',
  'CREATE INDEX IF NOT EXISTS audit_ts ON audit_log(ts)',
  'CREATE INDEX IF NOT EXISTS audit_project ON audit_log(project_id, ts)',
];

const LLM_POLICY_DDL = [
  'CREATE TABLE IF NOT EXISTS org_providers (provider TEXT PRIMARY KEY, enabled INTEGER NOT NULL, base_url TEXT, data_location TEXT NOT NULL, ciphertext TEXT, iv TEXT, key_fp TEXT, last4 TEXT, updated_at TEXT)',
  'CREATE TABLE IF NOT EXISTS org_models (provider TEXT, model TEXT, label TEXT, tier TEXT NOT NULL, context_window INTEGER, enabled INTEGER NOT NULL, PRIMARY KEY (provider, model))',
  'CREATE TABLE IF NOT EXISTS quotas (scope TEXT, scope_id TEXT, period TEXT, token_limit INTEGER, PRIMARY KEY (scope, scope_id, period))',
];

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'baseline',
    up: async (db) => {
      for (const sql of BASELINE) {
        await db.prepare(sql).run();
      }

      await addColumnIfMissing(db, 'chats', 'messages_key', 'TEXT');
    },
  },
  {
    version: 2,
    name: 'org',
    up: async (db) => {
      await addColumnIfMissing(db, 'users', 'display_name', 'TEXT');
      await addColumnIfMissing(db, 'users', 'email', 'TEXT');
      await addColumnIfMissing(db, 'users', 'role_source', "TEXT NOT NULL DEFAULT 'default'");
      await addColumnIfMissing(db, 'users', 'status', "TEXT NOT NULL DEFAULT 'active'");
      await addColumnIfMissing(db, 'users', 'last_seen_at', 'TEXT');

      /*
       * `role` goes last and the UPDATE directly after it, so a partial failure cannot leave `role` added without the UPDATE.
       * Only on first add: existing dogfood users are all IT staff; client installs start empty.
       */
      if (await addColumnIfMissing(db, 'users', 'role', "TEXT NOT NULL DEFAULT 'business'")) {
        await db.prepare("UPDATE users SET role = 'developer', role_source = 'manual'").run();
      }

      for (const sql of ORG_DDL) {
        await db.prepare(sql).run();
      }
    },
  },
  {
    version: 3,
    name: 'projects',

    // Lazy: migration.ts imports addColumnIfMissing from here, so avoid reading the import at module-eval time.
    up: (db) => migrateProjects(db),
  },
  {
    version: 4,
    name: 'llm_policy',
    up: async (db) => {
      for (const sql of LLM_POLICY_DDL) {
        await db.prepare(sql).run();
      }

      for (const c of ['user_id', 'project_id', 'task_class']) {
        await addColumnIfMissing(db, 'usage', c, 'TEXT');
      }

      await db.prepare('CREATE INDEX IF NOT EXISTS idx_usage_userid_ts ON usage(user_id, ts)').run();
    },
  },
  {
    version: 5,
    name: 'templates',
    up: async (db) => {
      await db.prepare(TEMPLATES_DDL).run();
      await addColumnIfMissing(db, 'projects', 'template_sha', 'TEXT');
    },
  },
  {
    version: 6,
    name: 'git',
    up: async (db) => {
      for (const sql of GIT_DDL) {
        await db.prepare(sql).run();
      }

      await addColumnIfMissing(db, 'git_hosts', 'svc_last4', 'TEXT');

      for (const [c, def] of [
        ['cycle', 'INTEGER NOT NULL DEFAULT 0'],
        ['pr_id', 'TEXT'],
        ['pr_url', 'TEXT'],
        ['pr_state', 'TEXT'],
      ]) {
        await addColumnIfMissing(db, 'projects', c, def);
      }
    },
  },
  {
    version: 7,
    name: 'git_token_refused',

    // When the git host last refused the user's own token; a new token or a send that works clears it.
    up: async (db) => {
      await addColumnIfMissing(db, 'user_secrets', 'refused_at', 'TEXT');
    },
  },
];

async function apply(db: D1Database, migrations: Migration[]): Promise<void> {
  await db
    .prepare(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)',
    )
    .run();

  const { results } = await db.prepare('SELECT version FROM schema_migrations').all<{ version: number }>();
  const done = new Set(results.map((r) => r.version));

  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (done.has(m.version)) {
      continue;
    }

    await m.up(db);
    await db
      .prepare('INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
      .bind(m.version, m.name, new Date().toISOString())
      .run();
  }
}

/** Applies every unrecorded migration in ascending order; memoized per D1 instance; a failed attempt is forgotten. */
export function migrate(db: D1Database, migrations: Migration[] = MIGRATIONS): Promise<void> {
  let ready = migrated.get(db);

  if (!ready) {
    ready = apply(db, migrations);
    ready.catch(() => migrated.delete(db));
    migrated.set(db, ready);
  }

  return ready;
}
