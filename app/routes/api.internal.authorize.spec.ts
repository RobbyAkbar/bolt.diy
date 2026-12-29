import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { action } from './api.internal.authorize';
import { acquireLease } from '~/lib/.server/projects/leases';
import { createProject, setMember, updateProject, type Project } from '~/lib/.server/projects/store';
import { projectsKit } from '~/lib/.server/projects/test-kit';

const SECRET = 's'.repeat(32);

let kit: Awaited<ReturnType<typeof projectsKit>>;
let db: D1Database;
let p: Project;
let ani: string;
let budi: string;

const ask = async (body: unknown, headers: Record<string, string> = { 'X-Rakit-Internal': SECRET }) =>
  (await kit.call(null, 'POST', '/api/internal/authorize', body, headers)).json();

const count = async (table: string) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

beforeEach(async () => {
  kit = await projectsKit([{ path: '/api/internal/authorize', action }]);
  db = kit.db;

  const [a, b, , , v, n] = await Promise.all(
    ['ani', 'budi', 'citra', 'root', 'vera', 'nonaktif'].map((s) => kit.user(s)),
  );
  ani = a.userId;
  budi = b.userId;

  p = await createProject(db, { name: 'Gudang', ownerId: ani });
  await setMember(db, p.id, budi, 'editor', ani);
  await setMember(db, p.id, v.userId, 'viewer', ani);
  await setMember(db, p.id, n.userId, 'editor', ani);
  await db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").bind(n.userId).run();
});

afterEach(() => vi.unstubAllEnvs());

describe('POST /api/internal/authorize', () => {
  it('wrong, empty or shorter-than-32 secret -> 404', async () => {
    const q = { subject: 'ani', sandboxId: p.sandboxId };

    const wrong: Record<string, string>[] = [
      { 'X-Rakit-Internal': 'x'.repeat(32) },
      {},
      { 'X-Rakit-Internal': 's'.repeat(31) },
    ];

    for (const headers of wrong) {
      const res = await kit.call(null, 'POST', '/api/internal/authorize', q, headers);
      expect(res.status).toBe(404);
    }

    (kit.context as any).cloudflare.env.RAKIT_INTERNAL_SECRET = 's'.repeat(31);
    expect(
      (await kit.call(null, 'POST', '/api/internal/authorize', q, { 'X-Rakit-Internal': 's'.repeat(31) })).status,
    ).toBe(404);
  });

  it('body that is not an object -> 400; no-store on the answer', async () => {
    const bad = await kit.call(null, 'POST', '/api/internal/authorize', [1], { 'X-Rakit-Internal': SECRET });
    expect(bad.status).toBe(400);

    const good = await kit.call(null, 'POST', '/api/internal/authorize', {}, { 'X-Rakit-Internal': SECRET });
    expect(good.headers.get('Cache-Control')).toBe('no-store');
  });

  it('lease holder -> write; other member -> read; quota belongs to the holder', async () => {
    await acquireLease(db, p.id, budi, Date.now());
    expect(await ask({ subject: 'budi', sandboxId: p.sandboxId })).toEqual({
      access: 'write',
      quotaOwner: budi,
      retain: true,
    });
    expect(await ask({ subject: 'ani', sandboxId: p.sandboxId })).toEqual({
      access: 'read',
      quotaOwner: budi,
      retain: true,
    });
    expect(await ask({ subject: 'vera', sandboxId: p.sandboxId })).toMatchObject({ access: 'read' });
  });

  it('empty or expired lease -> read, quota belongs to the asker', async () => {
    expect(await ask({ subject: 'ani', sandboxId: p.sandboxId })).toEqual({
      access: 'read',
      quotaOwner: ani,
      retain: true,
    });
    await acquireLease(db, p.id, budi, Date.now() - 400_000);
    expect(await ask({ subject: 'ani', sandboxId: p.sandboxId })).toEqual({
      access: 'read',
      quotaOwner: ani,
      retain: true,
    });
  });

  it('non-member, unknown subject, disabled user -> none; no new user row', async () => {
    const before = await count('users');

    for (const subject of ['citra', 'hantu', 'nonaktif']) {
      expect(await ask({ subject, sandboxId: p.sandboxId })).toEqual({
        access: 'none',
        quotaOwner: null,
        retain: true,
      });
    }

    expect(await count('users')).toBe(before);
  });

  it('ADMIN_USERS admin who is not a member gets read', async () => {
    expect(await ask({ subject: 'root', sandboxId: p.sandboxId })).toMatchObject({ access: 'read', retain: true });
  });

  it('preview host maps to the same sandbox; other host -> none without retain', async () => {
    expect(await ask({ subject: 'ani', host: `p-${p.sandboxId}-5173.rakit.example` })).toMatchObject({
      access: 'read',
    });
    expect(await ask({ subject: 'ani', host: 'toko.apps.rakit.example' })).toEqual({
      access: 'none',
      quotaOwner: null,
      retain: false,
    });
  });

  it('archived project -> none and no retain; without subject only retain is meaningful', async () => {
    expect(await ask({ sandboxId: p.sandboxId })).toEqual({ access: 'none', quotaOwner: null, retain: true });
    await updateProject(db, p.id, { archived: true });
    expect(await ask({ subject: 'ani', sandboxId: p.sandboxId })).toEqual({
      access: 'none',
      quotaOwner: null,
      retain: false,
    });
  });

  it('uses AUTH_PROVIDER || "basic" as the identity provider', async () => {
    delete (kit.context as any).cloudflare.env.AUTH_PROVIDER;

    const zed = await kit.user('zed'); // stored under provider 'basic'
    await setMember(db, p.id, zed.userId, 'viewer', ani);
    expect(await ask({ subject: 'zed', sandboxId: p.sandboxId })).toMatchObject({
      access: 'read',
      quotaOwner: zed.userId,
    });
    expect(await ask({ subject: 'ani', sandboxId: p.sandboxId })).toMatchObject({ access: 'none' }); // 'ani' lives under oidc
  });

  it('app: any known, active user may open it, without any project', async () => {
    const erik = await kit.user('erik'); // business role, member of nothing

    expect(await ask({ subject: 'erik', app: 'todo' })).toEqual({
      access: 'read',
      quotaOwner: null,
      retain: true,
      profile: { name: 'erik', email: null },
    });

    await db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").bind(erik.userId).run();
    expect(await ask({ subject: 'erik', app: 'todo' })).toEqual({ access: 'none', quotaOwner: null, retain: true });
  });

  it('app: profile carries the display name and email; empty display name -> subject', async () => {
    const set = (name: string | null) =>
      db.prepare("UPDATE users SET display_name = ?, email = 'a@example.com' WHERE id = ?").bind(name, ani).run();

    await set('Ani Lestari');
    expect(await ask({ subject: 'ani', app: 'todo' })).toMatchObject({
      profile: { name: 'Ani Lestari', email: 'a@example.com' },
    });

    for (const empty of ['', null]) {
      await set(empty);
      expect(await ask({ subject: 'ani', app: 'todo' })).toMatchObject({ profile: { name: 'ani' } });
    }
  });

  it('app: unknown or missing subject -> none, and no new user row', async () => {
    const before = await count('users');
    const none = { access: 'none', quotaOwner: null, retain: true };

    expect(await ask({ subject: 'nobody', app: 'todo' })).toEqual(none);
    expect(await ask({ app: 'todo' })).toEqual(none);
    expect(await count('users')).toBe(before);
  });

  it('app: wins over sandboxId and host; an invalid value -> none', async () => {
    await acquireLease(db, p.id, budi, Date.now());

    const q = { subject: 'budi', sandboxId: p.sandboxId, host: `p-${p.sandboxId}-5173.rakit.example` };
    expect(await ask({ ...q, app: 'todo' })).toMatchObject({ access: 'read', quotaOwner: null });

    for (const app of ['', null, 1, ['todo']]) {
      expect(await ask({ ...q, app })).toEqual({ access: 'none', quotaOwner: null, retain: true });
    }
  });
});
