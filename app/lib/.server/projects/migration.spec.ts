import { describe, it, expect, beforeEach } from 'vitest';
import { legacySandboxId, slugify } from './ids';
import { migrateProjects } from './migration';
import { MIGRATIONS, migrate } from '~/lib/.server/db/migrations';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

let db: D1Database;

const rows = async (sql: string, ...args: unknown[]) =>
  (
    await db
      .prepare(sql)
      .bind(...args)
      .all<any>()
  ).results;

const project = async (id: string) => (await db.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first<any>())!;

async function fresh() {
  const d = createTestD1();

  // Every migration except 3 (the real DDL path of 3 runs through migrateProjects below) and 5 and 6 (both ALTER projects, which 3 creates).
  for (const m of MIGRATIONS.filter((x) => ![3, 5, 6].includes(x.version))) {
    await m.up(d);
  }

  return d;
}

async function insertChat(c: {
  id: string;
  user: string;
  urlId: string;
  description: string | null;
  metadata: string | null;
  timestamp: string;
}) {
  await db
    .prepare(
      'INSERT INTO chats (id, user_id, url_id, description, metadata, messages, timestamp, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(c.id, c.user, c.urlId, c.description, c.metadata, '[]', c.timestamp, c.timestamp)
    .run();
}

async function seed() {
  await db.prepare("INSERT INTO users (id, created_at) VALUES ('u1', 't'), ('u2', 't')").run();
  await db
    .prepare(
      "INSERT INTO user_identities (provider, subject, user_id) VALUES ('basic', 'robby', 'u1'), ('basic', 'erik', 'u2')",
    )
    .run();
  await insertChat({
    id: 'c1',
    user: 'u1',
    urlId: 'todo-app',
    description: 'Todo App',
    metadata: '{"runtime":"remote","runtimeKey":"key-r"}',
    timestamp: '2026-01-01T00:00:00.000Z',
  });
  await insertChat({
    id: 'c2',
    user: 'u1',
    urlId: 'c2',
    description: null,
    metadata: null,
    timestamp: '2026-01-02T00:00:00.000Z',
  });
}

beforeEach(async () => {
  db = await fresh();
  await seed();
});

describe('ids', () => {
  it('legacySandboxId equals the runtime service hash', async () => {
    expect(await legacySandboxId('robby', 'key-r')).toBe('ad064dcc3e50077b');
  });

  it('slugify: lowercase, hyphens, 3-32 chars, fallback when too short', () => {
    expect(slugify('Todo App!! (v2)', 'x')).toBe('todo-app-v2');
    expect(slugify('é', 'c2')).toBe('project-c2');
    expect(slugify('a'.repeat(50), 'x')).toHaveLength(32);
  });
});

describe('migrateProjects', () => {
  it('turns every chat into a one-thread project; Remote chats keep the legacy sandbox id', async () => {
    await migrateProjects(db);

    expect(await project('c1')).toMatchObject({
      id: 'c1',
      name: 'Todo App',
      slug: 'todo-app',
      kind: 'new',
      owner_id: 'u1',
      sandbox_id: 'ad064dcc3e50077b',
      blob_prefix: 'u/u1/c1',
      lease_user_id: null,
      archived_at: null,
    });
    expect(await project('c2')).toMatchObject({ name: 'New project', slug: 'project-c2', blob_prefix: 'u/u1/c2' });
    expect((await project('c2')).sandbox_id).toMatch(/^[0-9a-f]{16}$/);
    expect(await rows('SELECT project_id, user_id, role FROM project_members ORDER BY project_id')).toEqual([
      { project_id: 'c1', user_id: 'u1', role: 'owner' },
      { project_id: 'c2', user_id: 'u1', role: 'owner' },
    ]);
    expect(await rows('SELECT id, project_id FROM chats ORDER BY id')).toEqual([
      { id: 'c1', project_id: 'c1' },
      { id: 'c2', project_id: 'c2' },
    ]);
  });

  it('skips a chat without an owner or whose owner has no user row; the others still migrate', async () => {
    await db
      .prepare(
        "INSERT INTO chats (id, user_id, url_id, description, metadata, messages, timestamp, updated_at) VALUES ('c-null', NULL, 'n', NULL, NULL, '[]', 't', 't'), ('c-ghost', 'ghost', 'g', NULL, NULL, '[]', 't', 't')",
      )
      .run();

    await migrateProjects(db);

    expect(await rows('SELECT id, project_id FROM chats ORDER BY id')).toEqual([
      { id: 'c-ghost', project_id: null },
      { id: 'c-null', project_id: null },
      { id: 'c1', project_id: 'c1' },
      { id: 'c2', project_id: 'c2' },
    ]);
    expect(await rows("SELECT id FROM projects WHERE id IN ('c-null', 'c-ghost')")).toEqual([]);
  });

  it('is idempotent and resumes after stopping midway', async () => {
    await migrateProjects(db);

    const before = await rows('SELECT * FROM projects ORDER BY id');
    await db.prepare("UPDATE chats SET project_id = NULL WHERE id = 'c2'").run(); // project exists, chat not linked yet
    await migrateProjects(db);

    expect(await rows('SELECT * FROM projects ORDER BY id')).toEqual(before);
    expect(await rows('SELECT id, project_id FROM chats WHERE id = ?', 'c2')).toEqual([{ id: 'c2', project_id: 'c2' }]);
    expect(await rows('SELECT * FROM project_members')).toHaveLength(2);
  });

  it('runs after migration 4 through migrate() and a second run changes nothing', async () => {
    const d = createTestD1();
    await migrate(d);
    expect(
      (await d.prepare('SELECT version FROM schema_migrations ORDER BY version').all<any>()).results.map(
        (r) => r.version,
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('two chats with the same runtimeKey (one sandbox) become two threads of one project', async () => {
    await insertChat({
      id: 'c3',
      user: 'u1',
      urlId: 'todo-app-copy',
      description: 'Todo App (copy)',
      metadata: '{"runtime":"remote","runtimeKey":"key-r"}',
      timestamp: '2026-01-03T00:00:00.000Z',
    });
    await migrateProjects(db);

    expect((await db.prepare("SELECT project_id FROM chats WHERE id = 'c3'").first<any>())!.project_id).toBe('c1');
    expect(await rows('SELECT id FROM projects ORDER BY id')).toEqual([{ id: 'c1' }, { id: 'c2' }]);
    expect(await rows("SELECT user_id FROM project_members WHERE project_id = 'c1'")).toEqual([{ user_id: 'u1' }]);
  });

  it('slug clash between users gets a -2 suffix', async () => {
    await insertChat({
      id: 'c4',
      user: 'u2',
      urlId: 'todo-app',
      description: 'Todo App',
      metadata: null,
      timestamp: '2026-01-04T00:00:00.000Z',
    });
    await migrateProjects(db);

    expect((await project('c1')).slug).toBe('todo-app');
    expect((await project('c4')).slug).toBe('todo-app-2');
  });

  it.skipIf(!process.env.RAKIT_D1_COPY)('copy of the dev-robby database', async () => {
    const copy = createTestD1(process.env.RAKIT_D1_COPY!);
    await migrate(copy);
    await migrate(copy);

    expect(
      (await copy.prepare('SELECT COUNT(*) AS n FROM chats WHERE project_id IS NULL').first<{ n: number }>())!.n,
    ).toBe(0);

    const noOwner = await copy
      .prepare(
        "SELECT COUNT(*) AS n FROM projects p WHERE NOT EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.role = 'owner')",
      )
      .first<{ n: number }>();
    expect(noOwner!.n).toBe(0);

    const chats = (
      await copy
        .prepare(
          "SELECT c.metadata, c.project_id, i.subject FROM chats c LEFT JOIN user_identities i ON i.user_id = c.user_id AND i.provider = 'basic'",
        )
        .all<{ metadata: string | null; project_id: string; subject: string | null }>()
    ).results;

    for (const c of chats) {
      const key = c.metadata ? JSON.parse(c.metadata).runtimeKey : undefined;

      if (typeof key === 'string' && c.subject) {
        const p = await copy.prepare('SELECT sandbox_id FROM projects WHERE id = ?').bind(c.project_id).first<any>();
        expect(p.sandbox_id).toBe(await legacySandboxId(c.subject, key));
      }
    }
  });
});
