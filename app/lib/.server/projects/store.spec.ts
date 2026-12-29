import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LEGACY_UNTITLED, UNTITLED } from './ids';
import {
  adoptProjectName,
  createProject,
  getProject,
  listMembers,
  removeMember,
  searchUsers,
  loadUser,
  setMember,
  updateProject,
  activeLease,
  claimTemplate,
  markTemplateApplied,
  releaseTemplate,
} from './store';
import { projectsKit } from './test-kit';
import type { OrgEnv } from '~/lib/.server/org/auth';

let db: D1Database;
let ani: OrgEnv, budi: OrgEnv, dina: OrgEnv;

beforeEach(async () => {
  const kit = await projectsKit();
  db = kit.db;
  ani = await kit.user('ani');
  budi = await kit.user('budi');
  dina = await kit.user('dev-dina');
});

afterEach(() => vi.unstubAllEnvs());

describe('project store', () => {
  it('template: claimed once, applied once for that template, released only before it is applied', async () => {
    const p = await createProject(db, { name: 'Gudang', ownerId: ani.userId });
    expect(p).toMatchObject({ templateId: null, templateSha: null });

    expect(await claimTemplate(db, p.id, 't1')).toBe(true);
    expect(await claimTemplate(db, p.id, 't2')).toBe(false);
    await releaseTemplate(db, p.id);
    expect(await getProject(db, p.id)).toMatchObject({ templateId: null });

    expect(await claimTemplate(db, p.id, 't1')).toBe(true);
    expect(await markTemplateApplied(db, p.id, 't2', 'abc')).toBe(false);
    expect(await markTemplateApplied(db, p.id, 't1', 'abc')).toBe(true);
    expect(await markTemplateApplied(db, p.id, 't1', 'def')).toBe(false);
    await releaseTemplate(db, p.id);
    expect(await getProject(db, p.id)).toMatchObject({ templateId: 't1', templateSha: 'abc' });
  });

  it('createProject: unique slug, random sandbox, prefix p/<id>, creator becomes owner', async () => {
    const a = await createProject(db, { name: 'Gudang', ownerId: ani.userId });
    const b = await createProject(db, { name: 'Gudang', ownerId: ani.userId });
    expect([a.slug, b.slug]).toEqual(['gudang', 'gudang-2']);
    expect(a).toMatchObject({ kind: 'new', blobPrefix: `p/${a.id}`, leaseUserId: null, archivedAt: null });
    expect(a.sandboxId).toMatch(/^[0-9a-f]{16}$/);
    expect(a.sandboxId).not.toBe(b.sandboxId);
    expect(await listMembers(db, a.id)).toMatchObject([{ userId: ani.userId, role: 'owner', globalRole: 'business' }]);
  });

  it('setMember: business cannot be reviewer; unknown user; last owner cannot be demoted or removed', async () => {
    const p = await createProject(db, { name: 'Stok', ownerId: ani.userId });
    expect(await setMember(db, p.id, budi.userId, 'reviewer', ani.userId)).toBe('business_reviewer');
    expect(await setMember(db, p.id, dina.userId, 'reviewer', ani.userId)).toBe('ok');
    expect(await setMember(db, p.id, 'nope', 'viewer', ani.userId)).toBe('unknown_user');
    expect(await setMember(db, p.id, ani.userId, 'editor', ani.userId)).toBe('last_owner');
    expect(await removeMember(db, p.id, ani.userId)).toBe('last_owner');
    expect(await removeMember(db, p.id, budi.userId)).toBe('not_member');
    expect(await removeMember(db, p.id, dina.userId)).toBe('ok');
  });

  it('two owners demoting or removing each other at once leave one owner', async () => {
    const owners = async (id: string) =>
      (await listMembers(db, id)).filter((member) => member.role === 'owner').map((member) => member.userId);

    const p = await createProject(db, { name: 'Stok', ownerId: ani.userId });
    await setMember(db, p.id, dina.userId, 'owner', ani.userId);

    const demoted = await Promise.all([
      setMember(db, p.id, ani.userId, 'editor', dina.userId),
      setMember(db, p.id, dina.userId, 'editor', ani.userId),
    ]);
    expect(demoted.sort()).toEqual(['last_owner', 'ok']);
    expect(await owners(p.id)).toHaveLength(1);

    const q = await createProject(db, { name: 'Kas', ownerId: ani.userId });
    await setMember(db, q.id, dina.userId, 'owner', ani.userId);

    const removed = await Promise.all([removeMember(db, q.id, ani.userId), removeMember(db, q.id, dina.userId)]);
    expect(removed.sort()).toEqual(['last_owner', 'ok']);
    expect(await owners(q.id)).toHaveLength(1);
  });

  it('archiving clears the lease; adoptProjectName only replaces the default name', async () => {
    const p = await createProject(db, { name: UNTITLED, ownerId: ani.userId });
    await db
      .prepare('UPDATE projects SET lease_user_id = ?, lease_expires_at = ? WHERE id = ?')
      .bind(ani.userId, new Date(Date.now() + 60_000).toISOString(), p.id)
      .run();
    expect(activeLease((await getProject(db, p.id))!, Date.now())).toMatchObject({ userId: ani.userId });

    await adoptProjectName(db, p.id, 'Stok');
    expect(await getProject(db, p.id)).toMatchObject({ name: 'Stok', slug: 'stok' });
    await adoptProjectName(db, p.id, 'Lain');
    expect(await getProject(db, p.id)).toMatchObject({ name: 'Stok', slug: 'stok' });

    const legacy = await createProject(db, { name: LEGACY_UNTITLED, ownerId: ani.userId });
    await adoptProjectName(db, legacy.id, 'Kas');
    expect(await getProject(db, legacy.id)).toMatchObject({ name: 'Kas', slug: 'kas' });

    const archived = await updateProject(db, p.id, { archived: true });
    expect(archived?.archivedAt).not.toBeNull();
    expect(archived).toMatchObject({ leaseUserId: null, leaseExpiresAt: null });
    expect((await updateProject(db, p.id, { archived: false }))?.archivedAt).toBeNull();
    expect(
      activeLease({ leaseUserId: 'u', leaseExpiresAt: new Date(Date.now() - 1).toISOString() }, Date.now()),
    ).toBeNull();
  });

  it('searchUsers: active non-members matching name or email, max 10', async () => {
    const p = await createProject(db, { name: 'Cari', ownerId: ani.userId });
    await db.prepare("UPDATE users SET email = 'budi@corp.example' WHERE id = ?").bind(budi.userId).run();
    expect((await searchUsers(db, p.id, 'budi@corp')).map((u) => u.userId)).toEqual([budi.userId]);
    expect((await searchUsers(db, p.id, 'ani')).map((u) => u.userId)).toEqual([]); // already a member
    await db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").bind(budi.userId).run();
    expect(await searchUsers(db, p.id, 'budi')).toEqual([]);
    expect(await searchUsers(db, p.id, 'dev-dina')).toMatchObject([{ userId: dina.userId, globalRole: 'developer' }]);
  });

  it('applies the ADMIN_USERS override when reading global roles', async () => {
    const kit = await projectsKit();
    const owner = await kit.user('ani');
    const root = await kit.user('root');
    await kit.db.prepare("UPDATE users SET role = 'business' WHERE id = ?").bind(root.userId).run(); // stored pre-override

    const p = await createProject(kit.db, { name: 'Admin', ownerId: owner.userId });
    expect((await loadUser(kit.db, root.userId))?.role).toBe('business');
    expect((await loadUser(kit.db, root.userId, kit.context))?.role).toBe('admin');
    expect((await searchUsers(kit.db, p.id, 'root', kit.context))[0]).toMatchObject({ globalRole: 'admin' });
    expect(await setMember(kit.db, p.id, root.userId, 'reviewer', owner.userId)).toBe('business_reviewer');
    expect(await setMember(kit.db, p.id, root.userId, 'reviewer', owner.userId, kit.context)).toBe('ok');
    expect((await listMembers(kit.db, p.id, kit.context)).find((m) => m.userId === root.userId)?.globalRole).toBe(
      'admin',
    );
  });

  it('activeLease treats a malformed expiry as expired', () => {
    expect(activeLease({ leaseUserId: 'u', leaseExpiresAt: 'garbage' }, Date.now())).toBeNull();
  });
});
