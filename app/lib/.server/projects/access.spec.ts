import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  requireBuildLease,
  requireProjectRole,
  resolveProjectRole,
  submissionSeam,
  listProjectsFor,
  type ProjectEnv,
} from './access';
import { createProject, getProject, setMember, updateProject, type Project } from './store';
import { projectsKit } from './test-kit';
import type { OrgEnv } from '~/lib/.server/org/auth';
import type { UsageContext } from '~/lib/.server/usage/identity';

let db: D1Database;
let root: OrgEnv, ani: OrgEnv, budi: OrgEnv, citra: OrgEnv, vera: OrgEnv, dina: OrgEnv;
let p: Project;
let context: UsageContext;

const originalSeam = submissionSeam.openProjectIds;

beforeEach(async () => {
  const kit = await projectsKit();
  db = kit.db;
  context = kit.context as unknown as UsageContext;
  [root, ani, budi, citra, vera, dina] = await Promise.all(
    ['root', 'ani', 'budi', 'citra', 'vera', 'dev-dina'].map((s) => kit.user(s)),
  );
  p = await createProject(db, { name: 'Gudang', ownerId: ani.userId });
  await setMember(db, p.id, budi.userId, 'editor', ani.userId);
  await setMember(db, p.id, vera.userId, 'viewer', ani.userId);
});

afterEach(() => {
  vi.unstubAllEnvs();
  submissionSeam.openProjectIds = originalSeam;
});

describe('resolveProjectRole', () => {
  it('admin is owner anywhere; member gets their role; non-member is null', async () => {
    expect(await resolveProjectRole(db, root.user, p)).toBe('owner');
    expect(await resolveProjectRole(db, budi.user, p)).toBe('editor');
    expect(await resolveProjectRole(db, citra.user, p)).toBeNull();
  });

  it('a reviewer whose global role is business is treated as editor', async () => {
    await db
      .prepare("UPDATE project_members SET role = 'reviewer' WHERE project_id = ? AND user_id = ?")
      .bind(p.id, budi.userId)
      .run();
    expect(await resolveProjectRole(db, budi.user, p)).toBe('editor');
  });

  it('a developer sees a project with an open submission as viewer (S9 seam)', async () => {
    expect(await resolveProjectRole(db, dina.user, p)).toBeNull();
    submissionSeam.openProjectIds = async () => [p.id];
    expect(await resolveProjectRole(db, dina.user, p)).toBe('viewer');
    expect(await resolveProjectRole(db, citra.user, p)).toBeNull();
  });
});

describe('listProjectsFor', () => {
  it('lists member projects, hides archived by default, admin sees all', async () => {
    const other = await createProject(db, { name: 'Lain', ownerId: citra.userId });
    expect((await listProjectsFor(db, budi.user)).map((v) => v.id)).toEqual([p.id]);
    expect((await listProjectsFor(db, root.user)).map((v) => v.id).sort()).toEqual([p.id, other.id].sort());
    await updateProject(db, p.id, { archived: true });
    expect(await listProjectsFor(db, budi.user)).toEqual([]);

    const archived = await listProjectsFor(db, budi.user, { archived: true });
    expect(archived).toMatchObject([{ id: p.id, role: 'editor', lease: null }]);
    expect(archived[0]).not.toHaveProperty('blobPrefix');
  });
});

describe('requireProjectRole', () => {
  it('non-member 404, insufficient role 403, archived + lease 409', async () => {
    expect(((await requireProjectRole(citra, p.id, 'read')) as Response).status).toBe(404);
    expect(((await requireProjectRole(citra, 'missing', 'read')) as Response).status).toBe(404);
    expect(((await requireProjectRole(vera, p.id, 'lease')) as Response).status).toBe(403);
    await updateProject(db, p.id, { archived: true });
    expect(((await requireProjectRole(ani, p.id, 'lease')) as Response).status).toBe(409);
    expect((await requireProjectRole(ani, p.id, 'manage')) as ProjectEnv).toMatchObject({ role: 'owner' });
  });
});

describe('requireBuildLease', () => {
  const as = (subject: string) => new Request('http://localhost/', { headers: { 'X-Auth-User': subject } });

  it('holder or empty lease → null (lease taken); held by someone else → 409; viewer → 403; non-member → 404', async () => {
    expect(await requireBuildLease(as('budi'), context, p.id)).toBeNull();
    expect((await getProject(db, p.id))!.leaseUserId).toBe(budi.userId);
    expect(await requireBuildLease(as('budi'), context, p.id)).toBeNull();

    const held = (await requireBuildLease(as('ani'), context, p.id))!;
    expect(held.status).toBe(409);
    expect(await held.json()).toEqual({ error: 'Workspace is held by someone else' });
    expect((await requireBuildLease(as('vera'), context, p.id))!.status).toBe(403);
    expect((await requireBuildLease(as('citra'), context, p.id))!.status).toBe(404);
    expect((await getProject(db, p.id))!.leaseUserId).toBe(budi.userId);
  });

  it('outside server mode it is a no-op', async () => {
    expect(await requireBuildLease(as('citra'), {} as UsageContext, p.id)).toBeNull();
  });
});
