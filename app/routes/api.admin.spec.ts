import { createStaticHandler, RouterContextProvider, type LoaderFunctionArgs } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loader as auditLoader } from './admin.audit';
import { loader as usageLoader } from './admin.usage';
import { loader as usersLoader } from './admin.users';
import { action as putAction } from './api.admin.role-mappings';
import { action as patchAction } from './api.admin.users.$id';
import { audit } from '~/lib/.server/org/audit';
import { requireUser, type OrgEnv } from '~/lib/.server/org/auth';
import { listRoleMappings } from '~/lib/.server/org/users';
import { recordUsage } from '~/lib/.server/usage/store';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

const { queryRoute } = createStaticHandler([
  { path: '/api/admin/users/:id', action: patchAction },
  { path: '/api/admin/role-mappings', action: putAction },
]);

let db: D1Database;
let env: Record<string, unknown>;
let adminId: string;
let targetId: string;

const ctx = (e: Record<string, unknown> = env) => ({ cloudflare: { env: e } });

async function call(method: string, path: string, body: unknown, user: string | null = 'robby', e = env) {
  const request = new Request(`http://localhost${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(user ? { 'X-Auth-User': user } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

  const requestContext = Object.assign(new RouterContextProvider(), { cloudflare: { env: e } });

  return (await queryRoute(request, { requestContext })) as Response;
}

const patch = (id: string, body: unknown, user?: string | null) => call('PATCH', `/api/admin/users/${id}`, body, user);
const put = (body: unknown, user?: string | null) => call('PUT', '/api/admin/role-mappings', body, user);

async function load(fn: (a: LoaderFunctionArgs) => unknown, query: string, user: string | null = 'robby', e = env) {
  const request = new Request(`http://localhost/admin/x${query}`, { headers: user ? { 'X-Auth-User': user } : {} });

  try {
    return (await fn({ request, context: ctx(e), params: {} } as unknown as LoaderFunctionArgs)) as any;
  } catch (error) {
    if (error instanceof Response) {
      return error;
    }

    throw error;
  }
}

const lastAudit = (action: string) =>
  db
    .prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY id DESC LIMIT 1')
    .bind(action)
    .first<{ detail: string; target_id: string; actor_id: string }>() as Promise<any>;

const auditCount = async () => (await db.prepare('SELECT COUNT(*) AS n FROM audit_log').first<{ n: number }>())!.n;
const mappings = () => db.prepare('SELECT grp, role FROM role_mappings ORDER BY grp').all();

beforeEach(async () => {
  vi.stubEnv('AUTH_PROVIDER', '');
  db = createTestD1();
  env = { AUTH_USER_HEADER: 'X-Auth-User', ADMIN_USERS: 'robby', USAGE_DB: db, HISTORY_BLOBS: {} as R2Bucket };

  const admin = (await requireUser(new Request('http://x/', { headers: { 'X-Auth-User': 'robby' } }), ctx())) as OrgEnv;
  const target = (await requireUser(new Request('http://x/', { headers: { 'X-Auth-User': 'erik' } }), ctx())) as OrgEnv;
  adminId = admin.userId;
  targetId = target.userId;
});

afterEach(() => vi.unstubAllEnvs());

describe('admin entry points', () => {
  const five = (user: string | null, e?: Record<string, unknown>) => [
    patch(targetId, { role: 'developer' }, user),
    put({ mappings: [] }, user),
    load(usersLoader, '', user, e),
    load(auditLoader, '', user, e),
    load(usageLoader, '', user, e),
  ];

  it('non-admin -> 403 on PATCH users, PUT role-mappings and the /admin/users, /admin/audit, /admin/usage loaders', async () => {
    for (const res of await Promise.all(five('erik'))) {
      expect(res.status).toBe(403);
    }

    const mutations = await db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('user.role_changed','role_mapping.changed')")
      .first<{ n: number }>();
    expect(mutations!.n).toBe(0);
  });

  it('not server mode -> 404 on all five', async () => {
    const off = { USAGE_DB: db };
    vi.stubEnv('AUTH_USER_HEADER', '');

    for (const res of await Promise.all([
      call('PATCH', `/api/admin/users/${targetId}`, { role: 'developer' }, 'robby', off),
      call('PUT', '/api/admin/role-mappings', { mappings: [] }, 'robby', off),
      load(usersLoader, '', 'robby', off),
      load(auditLoader, '', 'robby', off),
      load(usageLoader, '', 'robby', off),
    ])) {
      expect(res.status).toBe(404);
    }
  });
});

describe('PATCH /api/admin/users/:id', () => {
  it('role developer -> role_source manual + audit user.role_changed { from, to }', async () => {
    expect((await patch(targetId, { role: 'developer' })).status).toBe(200);
    expect(await db.prepare('SELECT role, role_source FROM users WHERE id = ?').bind(targetId).first()).toEqual({
      role: 'developer',
      role_source: 'manual',
    });
    expect(JSON.parse((await lastAudit('user.role_changed')).detail)).toEqual({ from: 'business', to: 'developer' });
    expect((await lastAudit('user.role_changed')).target_id).toBe(targetId);
  });

  it('role null -> role_source default (recomputed on the next request of that user)', async () => {
    await patch(targetId, { role: 'developer' });
    expect((await patch(targetId, { role: null })).status).toBe(200);
    expect(await db.prepare('SELECT role_source FROM users WHERE id = ?').bind(targetId).first()).toEqual({
      role_source: 'default',
    });

    const me = (await requireUser(new Request('http://x/', { headers: { 'X-Auth-User': 'erik' } }), ctx())) as OrgEnv;
    expect(me.user.role).toBe('business');
    expect(JSON.parse((await lastAudit('user.role_changed')).detail)).toEqual({ from: 'developer', to: null });
  });

  it('status disabled -> that user next request is 403; audit user.status_changed', async () => {
    const res = await patch(targetId, { status: 'disabled' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const next = (await requireUser(
      new Request('http://x/', { headers: { 'X-Auth-User': 'erik' } }),
      ctx(),
    )) as Response;
    expect(next.status).toBe(403);
    expect(JSON.parse((await lastAudit('user.status_changed')).detail)).toEqual({ status: 'disabled' });
  });

  it.each([{ role: 'business' }, { role: null }, { status: 'disabled' }])(
    'admin changing their own account with %j -> 400',
    async (body) => {
      const before = await auditCount();
      const res = await patch(adminId, body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'You cannot demote or disable your own account' });
      expect(await auditCount()).toBe(before);
    },
  );

  describe('bootstrap admin (listed in ADMIN_USERS)', () => {
    let bossId: string;

    beforeEach(async () => {
      env.ADMIN_USERS = 'robby,boss';
      bossId = ((await requireUser(new Request('http://x/', { headers: { 'X-Auth-User': 'boss' } }), ctx())) as OrgEnv)
        .userId;
    });

    it('cannot be disabled: 400, row unchanged, nothing audited', async () => {
      const before = await auditCount();
      const res = await patch(bossId, { status: 'disabled' });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'This account is listed in ADMIN_USERS and cannot be disabled here',
      });
      expect(await db.prepare('SELECT status FROM users WHERE id = ?').bind(bossId).first()).toEqual({
        status: 'active',
      });
      expect(await auditCount()).toBe(before);
    });

    it('a disabled one can be enabled', async () => {
      await db.prepare("UPDATE users SET status = 'disabled' WHERE id = ?").bind(bossId).run();
      expect((await patch(bossId, { status: 'active' })).status).toBe(200);
      expect(await db.prepare('SELECT status FROM users WHERE id = ?').bind(bossId).first()).toEqual({
        status: 'active',
      });
    });
  });

  it('unknown id -> 404; body without role or status, unknown role, bad types, non-JSON -> 400', async () => {
    const before = await auditCount();
    expect((await patch('nope', { role: 'developer' })).status).toBe(404);
    expect((await patch('nope', { status: 'disabled' })).status).toBe(404);

    for (const body of [
      {},
      { role: 'owner' },
      { role: 5 },
      { status: 'gone' },
      { status: null },
      [],
      'null',
      'not json',
    ]) {
      const res = await patch(targetId, body as any);
      expect(res.status).toBe(400);
      expect(typeof ((await res.json()) as any).error).toBe('string');
    }

    expect(await auditCount()).toBe(before);
  });
});

describe('PUT /api/admin/role-mappings', () => {
  it('replaces the whole list + audit role_mapping.changed { count }', async () => {
    await put({ mappings: [{ group: 'old', role: 'admin' }] });

    const res = await put({
      mappings: [
        { group: ' devs ', role: 'developer' },
        { group: 'ops', role: 'admin' },
      ],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await listRoleMappings(db)).toEqual([
      { group: 'devs', role: 'developer' },
      { group: 'ops', role: 'admin' },
    ]);
    expect(JSON.parse((await lastAudit('role_mapping.changed')).detail)).toEqual({ count: 2 });
  });

  it.each([
    [
      [{ group: 'cn=dev,ou=groups,dc=corp', role: 'developer' }],
      'Group names cannot contain "," or "=". Configure the identity provider to send group names, not DNs.',
    ],
    [[{ group: '  ', role: 'developer' }], 'Group name is required'],
    [
      [
        { group: 'devs', role: 'developer' },
        { group: 'devs', role: 'admin' },
      ],
      'Duplicate group: devs',
    ],
    [[{ group: 'devs', role: 'owner' }], 'Unknown role: owner'],
    [[{ group: 'a'.repeat(201), role: 'developer' }], 'Group name is too long'],
    [[{ group: 5, role: 'developer' }], 'Group name is required'],
    [[null], 'Invalid mapping'],
    [Array.from({ length: 201 }, (_, i) => ({ group: `g${i}`, role: 'developer' })), 'Too many mappings'],
  ])('mappings %j -> 400 %s, old list intact', async (list, error) => {
    await put({ mappings: [{ group: 'keep', role: 'admin' }] });

    const before = await auditCount();
    const res = await put({ mappings: list });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    expect((await mappings()).results).toEqual([{ grp: 'keep', role: 'admin' }]);
    expect(await auditCount()).toBe(before);
  });

  it('mappings not an array / body not JSON -> 400', async () => {
    for (const body of [{ mappings: 'x' }, {}, [], 'not json']) {
      expect((await put(body as any)).status).toBe(400);
    }
  });
});

describe('/admin/users loader', () => {
  it('lists users and flags bootstrap admins (subject in ADMIN_USERS) without leaking extra fields', async () => {
    const data = await load(usersLoader, '');
    const robby = data.users.find((u: any) => u.subject === 'robby');
    const erik = data.users.find((u: any) => u.subject === 'erik');

    expect(robby).toMatchObject({ bootstrapAdmin: true });
    expect(erik).toMatchObject({ bootstrapAdmin: false, role: 'business' });
    expect(Object.keys(erik).sort()).toEqual(
      ['bootstrapAdmin', 'email', 'id', 'lastSeenAt', 'name', 'role', 'roleSource', 'status', 'subject'].sort(),
    );
    expect(data.selfId).toBe(adminId);
    expect(data.mappings).toEqual([]);
  });

  it('flags a bootstrap admin matched through a stored email', async () => {
    await db.prepare("UPDATE users SET email = 'Erik@Corp.Example' WHERE id = ?").bind(targetId).run();

    const data = await load(usersLoader, '', 'robby', { ...env, ADMIN_USERS: 'robby, erik@corp.example' });
    expect(data.users.find((u: any) => u.id === targetId).bootstrapAdmin).toBe(true);
  });
});

describe('/admin/audit loader', () => {
  it('filters by action and pages with ?before=', async () => {
    for (let i = 0; i < 3; i++) {
      await audit({ db, user: null }, null, { action: 'demo.thing', detail: { i } });
    }

    await audit({ db, user: null }, null, { action: 'demo.other' });

    const filtered = await load(auditLoader, '?action=demo.thing');
    expect(filtered.rows.map((r: any) => r.action)).toEqual(['demo.thing', 'demo.thing', 'demo.thing']);

    const all = await load(auditLoader, '');
    const cursor = all.rows[1].id;
    const next = await load(auditLoader, `?before=${cursor}`);
    expect(next.rows[0].id).toBeLessThan(cursor);
    expect(next.rows.every((r: any) => r.id < cursor)).toBe(true);
    expect(filtered.rows[0].detail).toBe('{"i":2}');
  });
});

describe('/admin/usage loader', () => {
  it('rows include the display name when the subject is known', async () => {
    await db.prepare("UPDATE users SET display_name = 'Erik S' WHERE id = ?").bind(targetId).run();
    await recordUsage(db, {
      ts: new Date().toISOString(),
      user: 'erik',
      endpoint: 'chat',
      provider: 'A',
      model: 'm',
      keySource: 'server',
      tokens: { totalTokens: 5 },
    });
    await recordUsage(db, {
      ts: new Date().toISOString(),
      user: 'ghost',
      endpoint: 'chat',
      provider: 'A',
      model: 'm',
      keySource: 'server',
      tokens: { totalTokens: 1 },
    });

    const data = await load(usageLoader, '');
    expect(data.summary[0]).toMatchObject({ user: 'erik', name: 'Erik S' });
    expect(data.summary[1]).toMatchObject({ user: 'ghost', name: null });
  });
});
