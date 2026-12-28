import { beforeEach, describe, expect, it } from 'vitest';
import {
  createRegisteredRepo,
  deleteRegisteredRepo,
  getRegisteredRepo,
  listRegisteredRepos,
  updateRegisteredRepo,
  type RegisteredRepo,
} from './repos';
import { migrate } from '~/lib/.server/db/migrations';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const input = {
  name: 'Shop',
  description: null,
  gitHostId: 'h1',
  repoPath: 'corp/shop',
  baseBranch: 'main',
  audience: 'developer' as const,
};

describe('registered repos store', () => {
  let db: D1Database;

  beforeEach(async () => {
    db = createTestD1();
    await migrate(db);
  });

  it('creates as draft, lists, gets, updates and deletes', async () => {
    const repo = (await createRegisteredRepo(db, input, 'u1')) as RegisteredRepo;
    expect(repo).toMatchObject({ ...input, status: 'draft', onboardedBy: 'u1' });
    expect(await listRegisteredRepos(db)).toEqual([repo]);
    expect(await getRegisteredRepo(db, repo.id)).toEqual(repo);
    expect(await getRegisteredRepo(db, 'nope')).toBeNull();

    const up = await updateRegisteredRepo(db, repo.id, { status: 'active', audience: 'all', description: 'd' });
    expect(up).toMatchObject({ status: 'active', audience: 'all', description: 'd', name: 'Shop' });
    expect(await updateRegisteredRepo(db, 'nope', { name: 'x' })).toBeNull();

    expect(await deleteRegisteredRepo(db, repo.id)).toBe('deleted');
    expect(await deleteRegisteredRepo(db, repo.id)).toBe('missing');
  });

  it('the same host and path twice is a duplicate', async () => {
    await createRegisteredRepo(db, input, 'u1');
    expect(await createRegisteredRepo(db, { ...input, name: 'Other' }, 'u1')).toBe('duplicate');
    expect(await createRegisteredRepo(db, { ...input, gitHostId: 'h2' }, 'u1')).not.toBe('duplicate');
  });

  it('delete with a project row is in-use', async () => {
    const repo = (await createRegisteredRepo(db, input, 'u1')) as RegisteredRepo;
    await db
      .prepare(
        "INSERT INTO projects (id, slug, name, kind, owner_id, registered_repo_id, sandbox_id, blob_prefix, created_at, updated_at) VALUES ('p1','p1','P','existing','u1',?,'s1','p/p1','t','t')",
      )
      .bind(repo.id)
      .run();
    expect(await deleteRegisteredRepo(db, repo.id)).toBe('in-use');
    expect(await getRegisteredRepo(db, repo.id)).not.toBeNull();
  });
});
