import { describe, expect, it, vi } from 'vitest';
import { addColumnIfMissing, migrate, MIGRATIONS } from './migrations';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const tables = async (db: D1Database) =>
  (
    await db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all<{ name: string }>()
  ).results.map((r) => r.name);
const versions = async (db: D1Database) =>
  (await db.prepare('SELECT version FROM schema_migrations ORDER BY version').all<{ version: number }>()).results.map(
    (r) => r.version,
  );

// A new wrapper object is a new memo key, but the same underlying DB.
const createSameDb = (db: D1Database) => ({ prepare: db.prepare.bind(db) }) as D1Database;

describe('migrate', () => {
  it('empty DB: all baseline tables exist and version 1 is recorded', async () => {
    const db = createTestD1();
    await migrate(db);
    expect(await tables(db)).toEqual(
      expect.arrayContaining([
        'chats',
        'schema_migrations',
        'usage',
        'user_identities',
        'user_secrets',
        'user_settings',
        'users',
      ]),
    );
    expect(await versions(db)).toContain(1);
  });

  it('old DB (inline DDL already ran, has data): data intact, no error', async () => {
    const db = createTestD1();
    await db.prepare('CREATE TABLE users (id TEXT PRIMARY KEY, created_at TEXT NOT NULL)').run();
    await db.prepare("INSERT INTO users VALUES ('u1', '2026-11-01T00:00:00.000Z')").run();
    await migrate(db);
    expect(await db.prepare('SELECT id FROM users').first()).toEqual({ id: 'u1' });
  });

  it('old DB whose chats table predates messages_key: row intact, column added', async () => {
    const db = createTestD1();
    await db
      .prepare(
        'CREATE TABLE chats (id TEXT PRIMARY KEY, user_id TEXT, url_id TEXT, description TEXT, metadata TEXT, messages TEXT, timestamp TEXT, revision INTEGER, import_key TEXT, updated_at TEXT)',
      )
      .run();
    await db.prepare("INSERT INTO chats (id, user_id, messages) VALUES ('c1', 'u1', '[]')").run();
    await migrate(db);
    expect(await db.prepare("SELECT id, user_id, messages FROM chats WHERE id = 'c1'").first()).toEqual({
      id: 'c1',
      user_id: 'u1',
      messages: '[]',
    });

    const cols = (await db.prepare('PRAGMA table_info(chats)').all<{ name: string }>()).results.map((c) => c.name);
    expect(cols).toContain('messages_key');
  });

  it('called twice on the same instance: up runs only once', async () => {
    const up = vi.fn(async () => undefined);
    const db = createTestD1();
    await Promise.all([migrate(db, [{ version: 9, name: 'x', up }]), migrate(db, [{ version: 9, name: 'x', up }])]);
    expect(up).toHaveBeenCalledTimes(1);
  });

  it('recorded versions are skipped, lower unrecorded versions still run', async () => {
    const db = createTestD1();
    const a = vi.fn(async () => undefined);
    const b = vi.fn(async () => undefined);
    await migrate(db, [{ version: 5, name: 'b', up: b }]);
    await migrate(createSameDb(db), [
      { version: 4, name: 'a', up: a },
      { version: 5, name: 'b', up: b },
    ]);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it('failing up is not recorded, next attempt retries', async () => {
    const db = createTestD1();
    const up = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
    await expect(migrate(db, [{ version: 9, name: 'x', up }])).rejects.toThrow('boom');
    await migrate(db, [{ version: 9, name: 'x', up }]);
    expect(await versions(db)).toEqual([9]);
  });
});

describe('addColumnIfMissing', () => {
  it('true when adding, false when already present', async () => {
    const db = createTestD1();
    await db.prepare('CREATE TABLE t (id TEXT)').run();
    expect(await addColumnIfMissing(db, 't', 'x', 'TEXT')).toBe(true);
    expect(await addColumnIfMissing(db, 't', 'x', 'TEXT')).toBe(false);
  });

  it('returns false when a concurrent instance added the column first (duplicate column name)', async () => {
    const db = createTestD1();
    await db.prepare('CREATE TABLE t (id TEXT, x TEXT)').run();

    let hidden = false;

    const racing = {
      prepare: (sql: string) => {
        if (!hidden && sql.startsWith('PRAGMA table_info')) {
          hidden = true;
          return { all: async () => ({ results: [] }) };
        }

        return db.prepare(sql);
      },
    } as unknown as D1Database;
    expect(await addColumnIfMissing(racing, 't', 'x', 'TEXT')).toBe(false);
  });

  it('other ALTER errors still propagate', async () => {
    const db = createTestD1();
    await expect(addColumnIfMissing(db, 'no_such_table', 'x', 'TEXT')).rejects.toThrow();
  });
});

describe('migration 2 (org)', () => {
  it('existing users become developer/manual; new users business/default', async () => {
    const db = createTestD1();
    await migrate(db, [MIGRATIONS[0]]);
    await db.prepare("INSERT INTO users (id, created_at) VALUES ('old', '2026-11-01T00:00:00.000Z')").run();
    await migrate(createSameDb(db));
    await db.prepare("INSERT INTO users (id, created_at) VALUES ('new', '2026-12-14T00:00:00.000Z')").run();

    const rows = (await db.prepare('SELECT id, role, role_source, status FROM users ORDER BY id').all()).results;
    expect(rows).toEqual([
      { id: 'new', role: 'business', role_source: 'default', status: 'active' },
      { id: 'old', role: 'developer', role_source: 'manual', status: 'active' },
    ]);
  });

  it('re-run after the version record is lost does not overwrite changed roles', async () => {
    const db = createTestD1();
    await migrate(db);
    await db
      .prepare("INSERT INTO users (id, created_at, role, role_source) VALUES ('a', 'x', 'admin', 'manual')")
      .run();
    await db.prepare('DELETE FROM schema_migrations WHERE version = 2').run();
    await migrate(createSameDb(db));
    expect(await db.prepare("SELECT role FROM users WHERE id = 'a'").first()).toEqual({ role: 'admin' });
  });

  it('fails partway and is retried → pre-existing users still become developer/manual', async () => {
    const db = createTestD1();
    await migrate(db, [MIGRATIONS[0]]);
    await db.prepare("INSERT INTO users (id, created_at) VALUES ('old', '2026-11-01T00:00:00.000Z')").run();

    let failed = false;

    const flaky = {
      prepare: (sql: string) => {
        if (!failed && sql.includes('ADD COLUMN status')) {
          failed = true;
          throw new Error('transient');
        }

        return db.prepare(sql);
      },
    } as unknown as D1Database;
    await expect(migrate(flaky)).rejects.toThrow('transient');
    await migrate(createSameDb(db));
    expect(await db.prepare("SELECT role, role_source FROM users WHERE id = 'old'").first()).toEqual({
      role: 'developer',
      role_source: 'manual',
    });
    expect(await versions(db)).toContain(2);
  });

  it('role_mappings, org_settings, audit_log tables and audit indexes exist', async () => {
    const db = createTestD1();
    await migrate(db);
    expect(await tables(db)).toEqual(expect.arrayContaining(['role_mappings', 'org_settings', 'audit_log']));

    const idx = (
      await db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all<{ name: string }>()
    ).results.map((r) => r.name);
    expect(idx).toEqual(expect.arrayContaining(['audit_ts', 'audit_project']));
    expect(await versions(db)).toContain(2);
  });
});

describe('migration 7 (git token refused)', () => {
  it('adds user_secrets.refused_at; a second run is a no-op', async () => {
    const db = createTestD1();
    await migrate(db);
    await migrate(createSameDb(db));
    expect(await versions(db)).toContain(7);

    const cols = (await db.prepare('PRAGMA table_info(user_secrets)').all<{ name: string }>()).results;
    expect(cols.filter((c) => c.name === 'refused_at')).toHaveLength(1);
  });
});

describe('migration 6 (git)', () => {
  it('creates git tables and project columns; a second run is a no-op', async () => {
    const db = createTestD1();
    await migrate(db);
    await migrate(createSameDb(db));
    expect(await tables(db)).toEqual(expect.arrayContaining(['git_hosts', 'registered_repos']));
    expect(await versions(db)).toContain(6);

    const cols = async (t: string) =>
      (await db.prepare(`PRAGMA table_info(${t})`).all<{ name: string }>()).results.map((c) => c.name);

    expect(await cols('projects')).toEqual(expect.arrayContaining(['cycle', 'pr_id', 'pr_url', 'pr_state']));
    expect(await cols('git_hosts')).toContain('svc_last4');
  });
});

describe('migration 5 (templates)', () => {
  it('runs on a database already at 7: templates table and projects.template_sha; a second run is a no-op', async () => {
    const db = createTestD1();
    await migrate(
      db,
      MIGRATIONS.filter((m) => m.version !== 5),
    );
    expect(await tables(db)).not.toContain('templates');

    await migrate(createSameDb(db));
    await migrate(createSameDb(db));
    expect(await tables(db)).toContain('templates');
    expect(await versions(db)).toEqual([1, 2, 3, 4, 5, 6, 7]);

    const cols = (await db.prepare('PRAGMA table_info(projects)').all<{ name: string }>()).results;
    expect(cols.filter((c) => c.name === 'template_sha')).toHaveLength(1);
  });
});
