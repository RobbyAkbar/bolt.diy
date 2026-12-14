import { beforeEach, describe, expect, it } from 'vitest';
import { listRoleMappings, listUsers, replaceRoleMappings, setUserRole, setUserStatus } from './users';
import { migrate } from '~/lib/.server/db/migrations';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

let db: D1Database;

const run = (sql: string, ...v: unknown[]) =>
  db
    .prepare(sql)
    .bind(...v)
    .run();

const addUser = async (id: string, subject: string, name: string | null, role = 'business') => {
  await run('INSERT INTO users (id, created_at, display_name, role) VALUES (?, ?, ?, ?)', id, 'now', name, role);
  await run("INSERT INTO user_identities (provider, subject, user_id) VALUES ('basic', ?, ?)", subject, id);
};

beforeEach(async () => {
  db = createTestD1();
  await migrate(db);
});

describe('listUsers', () => {
  it('returns the documented shape ordered by name; name falls back to subject', async () => {
    await addUser('u2', 'zed', 'Zed Z');
    await addUser('u1', 'amy', 'amy A', 'developer');
    await addUser('u3', 'bob', null);

    expect((await listUsers(db)).map((u) => u.name)).toEqual(['amy A', 'bob', 'Zed Z']);
    expect((await listUsers(db))[0]).toEqual({
      id: 'u1',
      subject: 'amy',
      name: 'amy A',
      email: null,
      role: 'developer',
      roleSource: 'default',
      status: 'active',
      lastSeenAt: null,
    });
  });
});

describe('setUserRole', () => {
  it('manual role reports from/to; null goes back to default; unknown id -> null', async () => {
    await addUser('u1', 'amy', 'Amy');

    expect(await setUserRole(db, 'u1', 'developer')).toEqual({ from: 'business', to: 'developer' });
    expect((await listUsers(db))[0]).toMatchObject({ role: 'developer', roleSource: 'manual' });

    expect(await setUserRole(db, 'u1', null)).toEqual({ from: 'developer', to: null });
    expect((await listUsers(db))[0]).toMatchObject({ role: 'business', roleSource: 'default' });

    expect(await setUserRole(db, 'nope', 'admin')).toBeNull();
  });
});

describe('setUserStatus', () => {
  it('true when the user exists, false otherwise', async () => {
    await addUser('u1', 'amy', 'Amy');

    expect(await setUserStatus(db, 'u1', 'disabled')).toBe(true);
    expect((await listUsers(db))[0].status).toBe('disabled');
    expect(await setUserStatus(db, 'nope', 'disabled')).toBe(false);
  });
});

describe('role mappings', () => {
  it('replaces the whole list', async () => {
    await replaceRoleMappings(db, [{ group: 'a', role: 'developer' }]);
    await replaceRoleMappings(db, [
      { group: 'b', role: 'admin' },
      { group: 'c', role: 'developer' },
    ]);

    expect(await listRoleMappings(db)).toEqual([
      { group: 'b', role: 'admin' },
      { group: 'c', role: 'developer' },
    ]);
  });

  it('is atomic: a failing insert leaves the old list intact', async () => {
    await replaceRoleMappings(db, [{ group: 'a', role: 'developer' }]);

    // Same group twice violates the primary key halfway through the batch.
    await expect(
      replaceRoleMappings(db, [
        { group: 'x', role: 'admin' },
        { group: 'x', role: 'developer' },
      ]),
    ).rejects.toThrow();
    expect(await listRoleMappings(db)).toEqual([{ group: 'a', role: 'developer' }]);
  });
});
