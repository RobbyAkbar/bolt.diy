import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { action } from './api.projects.$id.lease';
import type { OrgEnv } from '~/lib/.server/org/auth';
import { createProject, setMember, type Project } from '~/lib/.server/projects/store';
import { projectsKit } from '~/lib/.server/projects/test-kit';

let db: D1Database;
let call: Awaited<ReturnType<typeof projectsKit>>['call'];
let budi: OrgEnv;
let lease: string;

beforeEach(async () => {
  const kit = await projectsKit([{ path: '/api/projects/:id/lease', action }]);
  db = kit.db;
  call = kit.call;

  const [ani, b, budi2, dina, vera] = await Promise.all(
    ['ani', 'budi', 'budi2', 'dev-dina', 'vera'].map((s) => kit.user(s)),
  );
  budi = b;

  const p: Project = await createProject(db, { name: 'Gudang', ownerId: ani.userId });
  await setMember(db, p.id, budi.userId, 'editor', ani.userId);
  await setMember(db, p.id, budi2.userId, 'editor', ani.userId);
  await setMember(db, p.id, dina.userId, 'reviewer', ani.userId);
  await setMember(db, p.id, vera.userId, 'viewer', ani.userId);
  lease = `/api/projects/${p.id}/lease`;
});

afterEach(() => vi.unstubAllEnvs());

describe('POST /api/projects/:id/lease', () => {
  it('editor takes an empty lease; another editor sees the holder; viewer 403; non-member 404', async () => {
    expect(await (await call('budi', 'POST', lease, { action: 'acquire' })).json()).toMatchObject({
      held: true,
      lease: { name: 'budi' },
    });
    expect(await (await call('ani', 'POST', lease, { action: 'heartbeat' })).json()).toMatchObject({
      held: false,
      lease: { name: 'budi' },
    });
    expect((await call('vera', 'POST', lease, { action: 'acquire' })).status).toBe(403);
    expect((await call('citra', 'POST', lease, { action: 'heartbeat' })).status).toBe(404);
  });

  it('takeover: editor 403; reviewer 200 and audited', async () => {
    await call('budi', 'POST', lease, { action: 'acquire' });
    expect((await call('budi2', 'POST', lease, { action: 'takeover' })).status).toBe(403);
    expect(await (await call('dev-dina', 'POST', lease, { action: 'takeover' })).json()).toMatchObject({ held: true });
    expect(await db.prepare("SELECT detail FROM audit_log WHERE action = 'project.lease_takeover'").first()).toEqual({
      detail: JSON.stringify({ from: budi.userId }),
    });
  });

  it('an unknown action is 400', async () => {
    const res = await call('budi', 'POST', lease, { action: 'steal' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid action' });
  });

  it('release frees the lease', async () => {
    await call('budi', 'POST', lease, { action: 'acquire' });
    expect(await (await call('budi', 'POST', lease, { action: 'release' })).json()).toEqual({
      held: false,
      lease: null,
    });
  });
});
