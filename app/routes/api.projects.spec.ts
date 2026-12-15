import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as projects from './api.projects';
import * as project from './api.projects.$id';
import * as members from './api.projects.$id.members';
import * as member from './api.projects.$id.members.$userId';
import type { OrgEnv } from '~/lib/.server/org/auth';
import { projectsKit } from '~/lib/.server/projects/test-kit';

const routes = [
  { path: '/api/projects', ...projects },
  { path: '/api/projects/:id', ...project },
  { path: '/api/projects/:id/members', ...members },
  { path: '/api/projects/:id/members/:userId', ...member },
];

let kit: Awaited<ReturnType<typeof projectsKit>>;
let call: typeof kit.call;
let ani: OrgEnv, budi: OrgEnv, vera: OrgEnv, root: OrgEnv;
let id: string;

const json = async (res: Response): Promise<any> => res.json();
const at = (u: OrgEnv) => `/api/projects/${id}/members/${u.userId}`;
const rows = async (sql: string) => (await kit.db.prepare(sql).all<Record<string, unknown>>()).results;

const count = async (from: string) =>
  (await kit.db.prepare(`SELECT COUNT(*) AS n FROM ${from}`).first<{ n: number }>())!.n;

beforeEach(async () => {
  kit = await projectsKit(routes);
  call = kit.call;
  [ani, budi, vera, root] = await Promise.all(['ani', 'budi', 'vera', 'root'].map((s) => kit.user(s)));
  id = (await json(await call('ani', 'POST', '/api/projects', { name: 'Gudang' }))).id;
});

afterEach(() => vi.unstubAllEnvs());

describe('projects API', () => {
  it('POST creates a project owned by the caller and audits it; the list only has visible projects', async () => {
    const list = await json(await call('ani', 'GET', '/api/projects'));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id, name: 'Gudang', slug: 'gudang', role: 'owner', lease: null, archivedAt: null });
    expect(await json(await call('citra', 'GET', '/api/projects'))).toEqual([]);
    expect((await json(await call('root', 'GET', '/api/projects')))[0]).toMatchObject({ id, role: 'owner' });
    expect(await count("audit_log WHERE action = 'project.created'")).toBe(1);
    expect((await call('ani', 'POST', '/api/projects', { name: '' })).status).toBe(400);
  });

  it('a non-member gets 404 on every project route', async () => {
    for (const [m, path, body] of [
      ['GET', `/api/projects/${id}`],
      ['PATCH', `/api/projects/${id}`, { name: 'x' }],
      ['DELETE', `/api/projects/${id}`],
      ['GET', `/api/projects/${id}/members`],
      ['GET', at(ani)],
      ['PUT', at(budi), { role: 'viewer' }],
      ['DELETE', at(ani)],
    ] as const) {
      expect((await call('citra', m, path, body)).status, `${m} ${path}`).toBe(404);
    }
  });

  it('owner adds, changes and removes members; an editor cannot (403)', async () => {
    expect((await call('ani', 'PUT', at(budi), { role: 'editor' })).status).toBe(200);
    expect((await call('budi', 'PUT', at(vera), { role: 'viewer' })).status).toBe(403);
    expect((await call('ani', 'PUT', at(budi), { role: 'reviewer' })).status).toBe(400);
    expect((await call('ani', 'PUT', at(budi), { role: 'boss' })).status).toBe(400);
    expect((await call('ani', 'PUT', `/api/projects/${id}/members/nobody`, { role: 'viewer' })).status).toBe(404);
    expect((await call('ani', 'DELETE', at(ani))).status).toBe(409);
    expect((await call('ani', 'DELETE', at(budi))).status).toBe(200);
    expect((await call('ani', 'DELETE', at(budi))).status).toBe(404);
    expect(await rows("SELECT detail FROM audit_log WHERE action = 'project.member_changed' ORDER BY id")).toEqual([
      { detail: JSON.stringify({ userId: budi.userId, role: 'editor' }) },
      { detail: JSON.stringify({ userId: budi.userId, role: null }) },
    ]);
  });

  it('GET a member returns it for any reader; unknown member is 404', async () => {
    await call('ani', 'PUT', at(vera), { role: 'viewer' });
    expect(await json(await call('vera', 'GET', at(ani)))).toMatchObject({ userId: ani.userId, role: 'owner' });
    expect((await call('vera', 'GET', at(budi))).status).toBe(404);
  });

  it('candidate search is owner-only and excludes existing members', async () => {
    const search = (who: string, q: string) => call(who, 'GET', `/api/projects/${id}/members?q=${q}`);
    expect((await json(await search('ani', 'bu'))).candidates.map((c: any) => c.userId)).toEqual([budi.userId]);
    expect((await json(await search('ani', 'b'))).candidates).toEqual([]);
    await call('ani', 'PUT', at(budi), { role: 'editor' });
    expect((await json(await search('ani', 'bu'))).candidates).toEqual([]);
    expect((await search('budi', '')).status).toBe(403);
    expect(Object.keys(await json(await call('budi', 'GET', `/api/projects/${id}/members`)))).toEqual(['members']);
  });

  it('an ADMIN_USERS admin shows as globalRole admin and can be set as reviewer', async () => {
    const search = await json(await call('ani', 'GET', `/api/projects/${id}/members?q=root`));
    expect(search.candidates).toEqual([expect.objectContaining({ userId: root.userId, globalRole: 'admin' })]);
    expect((await call('ani', 'PUT', at(root), { role: 'reviewer' })).status).toBe(200);

    const list = (await json(await call('ani', 'GET', `/api/projects/${id}/members`))).members;
    expect(list.find((m: any) => m.userId === root.userId)).toMatchObject({ role: 'reviewer', globalRole: 'admin' });
  });

  it('PATCH edits the project; DELETE archives: hidden from the list, shown with ?archived=1, audited', async () => {
    expect(await json(await call('ani', 'PATCH', `/api/projects/${id}`, { name: 'Gudang 2' }))).toMatchObject({
      name: 'Gudang 2',
    });
    expect(await count("audit_log WHERE action = 'project.archived'")).toBe(0);
    expect(await json(await call('ani', 'DELETE', `/api/projects/${id}`))).toEqual({ ok: true });
    expect(await json(await call('ani', 'GET', '/api/projects'))).toEqual([]);
    expect((await json(await call('ani', 'GET', '/api/projects?archived=1'))).map((p: any) => p.id)).toEqual([id]);
    expect((await json(await call('ani', 'PATCH', `/api/projects/${id}`, { archived: false }))).archivedAt).toBeNull();
    expect(await rows("SELECT detail FROM audit_log WHERE action = 'project.archived' ORDER BY id")).toEqual([
      { detail: JSON.stringify({ archived: true }) },
      { detail: JSON.stringify({ archived: false }) },
    ]);
  });

  it('outside server mode every route is 404', async () => {
    (kit.context as any).cloudflare.env.AUTH_USER_HEADER = '';

    for (const [m, path] of [
      ['GET', '/api/projects'],
      ['GET', `/api/projects/${id}`],
      ['GET', `/api/projects/${id}/members`],
      ['GET', at(ani)],
    ] as const) {
      expect((await call('ani', m, path)).status, path).toBe(404);
    }
  });
});
