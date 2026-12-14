import { describe, expect, it, vi } from 'vitest';
import { addColumnIfMissing, migrate } from './migrations';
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
});
