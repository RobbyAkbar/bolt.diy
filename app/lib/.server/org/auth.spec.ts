import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isServerMode, requireAdminPage, requireRole, requireUser, withUser, type OrgEnv } from './auth';
import { migrate } from '~/lib/.server/db/migrations';
import { requireLlmUser } from '~/lib/.server/usage/identity';
import { createTestD1 } from '~/lib/.server/usage/test-d1';

let db: D1Database;
let c: any;
let o: any; // identity-provider proxy: profile headers honoured

const ctx = (env: Record<string, unknown> = {}) => ({
  cloudflare: { env: { AUTH_USER_HEADER: 'X-Auth-User', USAGE_DB: db, HISTORY_BLOBS: {} as R2Bucket, ...env } },
});
const as = (subject: string | null, headers: Record<string, string> = {}, init: RequestInit = {}) =>
  new Request('http://app/api/x', {
    ...init,
    headers: { ...(subject === null ? {} : { 'X-Auth-User': subject }), ...headers },
  });
const roleOf = async (subject: string, headers: Record<string, string> = {}, context = c) =>
  ((await requireUser(as(subject, headers), context)) as OrgEnv).user.role;
const set = (sql: string, ...v: unknown[]) =>
  db
    .prepare(sql)
    .bind(...v)
    .run();

const row = (id: string) => db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<any>();

// readEnv falls back to process.env: keep the suite independent of the shell.
beforeEach(async () => {
  vi.stubEnv('AUTH_PROVIDER', '');
  db = createTestD1();
  await migrate(db);
  c = ctx();
  o = ctx({ AUTH_PROVIDER: 'oidc' });
});

afterEach(() => vi.unstubAllEnvs());

describe('requireUser', () => {
  it('not server mode -> 404; no header -> 401', async () => {
    expect(((await requireUser(as('a'), { cloudflare: { env: {} } })) as Response).status).toBe(404);
    expect(((await requireUser(as('a'), ctx({ HISTORY_BLOBS: undefined }))) as Response).status).toBe(404);
    expect(isServerMode(c)).toBe(true);

    const res = (await requireUser(as(null), c)) as Response;
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Authentication required' });
    expect(((await requireUser(as('   '), c)) as Response).status).toBe(401);
  });

  it('new subject -> business/default, name falls back to subject, first_login audited once even for concurrent requests', async () => {
    const [a, b] = (await Promise.all([requireUser(as('erik'), c), requireUser(as('erik'), c)])) as OrgEnv[];
    expect(a.userId).toBe(b.userId);
    expect(a.user).toMatchObject({ subject: 'erik', name: 'erik', email: null, role: 'business', groups: [] });
    expect(
      (await db
        .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'user.first_login'")
        .first<{ n: number }>())!.n,
    ).toBe(1);
    expect(await row(a.userId)).toMatchObject({ role: 'business', role_source: 'default', display_name: 'erik' });
  });

  it('header values are trimmed; groups drop empty pieces', async () => {
    const env = (await requireUser(
      as('  erik ', { 'X-Auth-Name': '  Erik K ', 'X-Auth-Email': ' e@x.io ', 'X-Auth-Groups': ' a , ,b,, ' }),
      o,
    )) as OrgEnv;
    expect(env.user).toMatchObject({ subject: 'erik', name: 'Erik K', email: 'e@x.io', groups: ['a', 'b'] });
  });

  it.each([
    ['robby', {}],
    ['x1', { 'X-Auth-Email': 'Robby@Corp.Example' }],
  ])('ADMIN_USERS matches subject or (oidc) email -> admin', async (subject, headers) => {
    expect(
      await roleOf(subject, headers, ctx({ AUTH_PROVIDER: 'oidc', ADMIN_USERS: 'robby, robby@corp.example' })),
    ).toBe('admin');
  });

  it('ADMIN_USERS is case-insensitive and trims entries; empty list makes nobody admin', async () => {
    expect(await roleOf('Robby', {}, ctx({ ADMIN_USERS: '  ROBBY ,x' }))).toBe('admin');
    expect(await roleOf('robby', {}, ctx({ ADMIN_USERS: '' }))).toBe('business');
    expect(await roleOf('robby', {}, ctx({ ADMIN_USERS: ' , ' }))).toBe('business');
  });

  it('group mapping: highest role wins; revoked group -> back to business', async () => {
    await set("INSERT INTO role_mappings VALUES ('devs', 'developer'), ('it-admins', 'admin')");
    expect(await roleOf('sari', { 'X-Auth-Groups': 'staff, devs' }, o)).toBe('developer');
    expect(await roleOf('sari', { 'X-Auth-Groups': 'devs,it-admins' }, o)).toBe('admin');
    expect(await roleOf('sari', { 'X-Auth-Groups': 'staff' }, o)).toBe('business');
  });

  it('group matching is exact: no substring or prefix match, LDAP DN pieces never match', async () => {
    await set("INSERT INTO role_mappings VALUES ('groups', 'admin'), ('dev', 'developer')");
    expect(await roleOf('budi', { 'X-Auth-Groups': 'cn=dev,ou=groups,dc=corp' }, o)).toBe('business');
    expect(await roleOf('budi', { 'X-Auth-Groups': 'developers,mygroups,GROUPS' }, o)).toBe('business');
    expect(await roleOf('budi', { 'X-Auth-Groups': 'dev' }, o)).toBe('developer');
  });

  it('manual role is not overwritten by groups', async () => {
    await set("INSERT INTO role_mappings VALUES ('it-admins', 'admin')");

    const { userId } = (await requireUser(as('sari'), o)) as OrgEnv;
    await set("UPDATE users SET role = 'developer', role_source = 'manual' WHERE id = ?", userId);
    expect(await roleOf('sari', { 'X-Auth-Groups': 'it-admins' }, o)).toBe('developer');
    expect(await row(userId)).toMatchObject({ role: 'developer', role_source: 'manual' });
  });

  it('a manual role set between the read and the write survives', async () => {
    await set("INSERT INTO role_mappings VALUES ('it-admins', 'admin')");

    const { userId } = (await requireUser(as('sari'), o)) as OrgEnv;

    // Injects the admin's PATCH right before the role UPDATE runs.
    const racing = {
      prepare: (sql: string) => {
        const stmt: any = db.prepare(sql);

        return !sql.includes('role = ?')
          ? stmt
          : {
              bind: (...v: unknown[]) => ({
                run: async () => {
                  await set("UPDATE users SET role = 'developer', role_source = 'manual' WHERE id = ?", userId);
                  return stmt.bind(...v).run();
                },
              }),
            };
      },
    } as unknown as D1Database;
    const res = (await requireUser(
      as('sari', { 'X-Auth-Groups': 'it-admins' }),
      ctx({ AUTH_PROVIDER: 'oidc', USAGE_DB: racing }),
    )) as OrgEnv;
    expect(res.user.role).toBe('admin');
    expect(await row(userId)).toMatchObject({ role: 'developer', role_source: 'manual' });
  });

  it('ADMIN_USERS beats a manual business row, without rewriting the manual row', async () => {
    const { userId } = (await requireUser(as('robby'), c)) as OrgEnv;
    await set("UPDATE users SET role = 'business', role_source = 'manual' WHERE id = ?", userId);
    expect(await roleOf('robby', {}, ctx({ ADMIN_USERS: 'robby' }))).toBe('admin');
    expect(await row(userId)).toMatchObject({ role: 'business', role_source: 'manual' });
  });

  it('a stored role that is not one of the three is treated as business', async () => {
    const { userId } = (await requireUser(as('sari'), c)) as OrgEnv;
    await set("UPDATE users SET role = 'superuser', role_source = 'manual' WHERE id = ?", userId);
    expect(await roleOf('sari')).toBe('business');
    await set("INSERT INTO role_mappings VALUES ('g', 'root')");
    await set("UPDATE users SET role_source = 'default' WHERE id = ?", userId);
    expect(await roleOf('sari', { 'X-Auth-Groups': 'g' }, o)).toBe('business');
  });

  it('disabled -> 403 Account disabled, even for an ADMIN_USERS subject', async () => {
    const { userId } = (await requireUser(as('erik'), c)) as OrgEnv;
    await set("UPDATE users SET status = 'disabled' WHERE id = ?", userId);

    for (const context of [c, ctx({ ADMIN_USERS: 'erik' })]) {
      const res = (await requireUser(as('erik'), context)) as Response;
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Account disabled' });
    }
  });

  it('AUTH_PROVIDER=oidc keeps identities separate from basic with the same subject', async () => {
    const basic = (await requireUser(as('erik'), c)) as OrgEnv;
    const oidc = (await requireUser(as('erik'), ctx({ AUTH_PROVIDER: 'oidc' }))) as OrgEnv;
    expect(oidc.userId).not.toBe(basic.userId);
  });

  it('second request within 5 minutes without changes -> no UPDATE users; a stale last_seen_at -> UPDATE', async () => {
    await requireUser(as('erik'), c);

    const prepare = vi.spyOn(db, 'prepare');
    await requireUser(as('erik'), c);
    expect(prepare.mock.calls.filter(([sql]) => /^\s*UPDATE users/i.test(sql))).toHaveLength(0);

    prepare.mockClear();
    await db.prepare("UPDATE users SET last_seen_at = '2000-01-01T00:00:00.000Z'").run();
    prepare.mockClear();
    await requireUser(as('erik'), c);
    expect(prepare.mock.calls.filter(([sql]) => /^\s*UPDATE users/i.test(sql))).toHaveLength(1);
  });

  it('a changed name is written back', async () => {
    const { userId } = (await requireUser(as('erik', { 'X-Auth-Name': 'Erik' }), o)) as OrgEnv;
    await requireUser(as('erik', { 'X-Auth-Name': 'Erik K' }), o);
    expect((await row(userId)).display_name).toBe('Erik K');
  });
});

describe('profile headers are trusted only from an identity-provider proxy', () => {
  it.each([[undefined], ['basic']])(
    'AUTH_PROVIDER=%s: spoofed X-Auth-Email matching ADMIN_USERS is ignored',
    async (provider) => {
      const context = ctx({ ADMIN_USERS: 'robby', AUTH_PROVIDER: provider });
      const env = (await requireUser(as('mallory', { 'X-Auth-Email': 'robby' }), context)) as OrgEnv;
      expect(env.user.role).toBe('business');
      expect(env.user.email).toBeNull();
    },
  );

  it('basic/unset: spoofed X-Auth-Groups gives no role and no groups', async () => {
    await set("INSERT INTO role_mappings VALUES ('it-admins', 'admin')");

    const env = (await requireUser(as('mallory', { 'X-Auth-Groups': 'it-admins' }), c)) as OrgEnv;
    expect(env.user.role).toBe('business');
    expect(env.user.groups).toEqual([]);
  });

  it('basic/unset: X-Auth-Name is ignored and changing it causes no UPDATE users', async () => {
    const first = (await requireUser(as('erik', { 'X-Auth-Name': 'Someone Else' }), c)) as OrgEnv;
    expect(first.user.name).toBe('erik');

    const prepare = vi.spyOn(db, 'prepare');
    await requireUser(as('erik', { 'X-Auth-Name': 'Another' }), c);
    expect(prepare.mock.calls.filter(([sql]) => /^\s*UPDATE users/i.test(sql))).toHaveLength(0);
  });

  it('oidc: an email without @ never matches ADMIN_USERS; a real email does', async () => {
    const bare = ctx({ AUTH_PROVIDER: 'oidc', ADMIN_USERS: 'robby' });
    expect(await roleOf('other', { 'X-Auth-Email': 'robby' }, bare)).toBe('business');

    const real = ctx({ AUTH_PROVIDER: 'oidc', ADMIN_USERS: 'robby@corp.example' });
    expect(await roleOf('other', { 'X-Auth-Email': 'robby@corp.example' }, real)).toBe('admin');
  });

  it('the subject is still matched against ADMIN_USERS in basic mode', async () => {
    expect(await roleOf('robby', {}, ctx({ ADMIN_USERS: 'robby' }))).toBe('admin');
  });

  it('AUTH_PROVIDER unset stores identities under provider basic', async () => {
    await requireUser(as('erik'), c);
    expect(await db.prepare('SELECT provider FROM user_identities WHERE subject = ?').bind('erik').first()).toEqual({
      provider: 'basic',
    });
  });
});

describe('AUTH_PROVIDER is normalised and profile headers are trusted only for oidc', () => {
  const spoof = { 'X-Auth-Groups': 'it-admins', 'X-Auth-Email': 'robby@corp.example' };

  it.each(['Basic', ' BASIC ', 'basci', 'saml'])('AUTH_PROVIDER=%j ignores profile headers', async (provider) => {
    await set("INSERT INTO role_mappings VALUES ('it-admins', 'admin')");

    const context = ctx({ AUTH_PROVIDER: provider, ADMIN_USERS: 'robby@corp.example' });
    const env = (await requireUser(as('mallory', spoof), context)) as OrgEnv;
    expect(env.user).toMatchObject({ role: 'business', groups: [], email: null, name: 'mallory' });
  });

  it("AUTH_PROVIDER=' OIDC ' trusts the headers", async () => {
    await set("INSERT INTO role_mappings VALUES ('it-admins', 'admin')");

    const env = (await requireUser(as('sari', spoof), ctx({ AUTH_PROVIDER: ' OIDC ' }))) as OrgEnv;
    expect(env.user).toMatchObject({ role: 'admin', groups: ['it-admins'], email: 'robby@corp.example' });
  });

  it('Basic, unset and basic are one identity space', async () => {
    const ids = [ctx({ AUTH_PROVIDER: 'Basic' }), c, ctx({ AUTH_PROVIDER: 'basic' })].map(
      async (context) => ((await requireUser(as('erik'), context)) as OrgEnv).userId,
    );
    expect(new Set(await Promise.all(ids)).size).toBe(1);
    expect(await db.prepare('SELECT DISTINCT provider FROM user_identities').all()).toMatchObject({
      results: [{ provider: 'basic' }],
    });
  });
});

describe('bootstrap admins are not persisted as admin', () => {
  it('row keeps the pre-override role; removing the subject from ADMIN_USERS drops back to business', async () => {
    const withAdmin = ctx({ ADMIN_USERS: 'robby' });
    const env = (await requireUser(as('robby'), withAdmin)) as OrgEnv;
    expect(env.user.role).toBe('admin');
    expect(await row(env.userId)).toMatchObject({ role: 'business', role_source: 'default' });
    expect(await roleOf('robby', {}, ctx({ ADMIN_USERS: '' }))).toBe('business');
  });

  it('group-derived role is what the row stores for a bootstrap admin', async () => {
    await set("INSERT INTO role_mappings VALUES ('devs', 'developer')");

    const env = (await requireUser(
      as('robby', { 'X-Auth-Groups': 'devs' }),
      ctx({ AUTH_PROVIDER: 'oidc', ADMIN_USERS: 'robby' }),
    )) as OrgEnv;
    expect(env.user.role).toBe('admin');
    expect(await row(env.userId)).toMatchObject({ role: 'developer', role_source: 'group' });
  });
});

describe('requireRole / requireAdminPage', () => {
  it('business asking for admin -> 403 Forbidden + access.denied audit row', async () => {
    const res = (await requireRole(as('erik'), c, 'admin')) as Response;
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });

    const audit = await db.prepare("SELECT detail FROM audit_log WHERE action = 'access.denied'").first<any>();
    expect(JSON.parse(audit.detail)).toEqual({ path: '/api/x', required: ['admin'] });
  });

  it('allowed role passes; requireAdminPage throws the Response for others', async () => {
    expect(await requireRole(as('erik'), c, 'business', 'developer')).toMatchObject({ user: { role: 'business' } });
    await expect(requireAdminPage(as('erik'), c)).rejects.toMatchObject({ status: 403 });
    await expect(requireAdminPage(as('erik'), { cloudflare: { env: {} } })).rejects.toMatchObject({ status: 404 });
    expect((await requireAdminPage(as('robby'), ctx({ ADMIN_USERS: 'robby' }))).user.role).toBe('admin');
  });
});

describe('withUser', () => {
  const run = (request: Request, opts = {}, handler = async () => Response.json({ ok: true })) =>
    withUser({ request, context: c }, opts, handler);

  it('adds no-store, maps errors, checks method, role and Origin', async () => {
    const ok = await run(as('erik'));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('Cache-Control')).toBe('no-store');

    expect((await run(as(null))).headers.get('Cache-Control')).toBe('no-store');
    expect((await run(as('erik'), { methods: ['POST'] })).status).toBe(405);
    expect((await run(as('erik'), { roles: ['admin'] })).status).toBe(403);
    expect((await run(as('erik', { Origin: 'https://evil.example' }, { method: 'POST' }))).status).toBe(403);
    expect(
      (
        await run(as('erik'), {}, async () => {
          throw new Error('UNIQUE constraint failed: x');
        })
      ).status,
    ).toBe(409);
  });
});

describe('requireLlmUser', () => {
  it('header set without D1 -> null with a user, 401 without; no header -> null', async () => {
    const noDb = { cloudflare: { env: { AUTH_USER_HEADER: 'X-Auth-User' } } };
    expect(await requireLlmUser(as('erik'), noDb)).toBeNull();
    expect((await requireLlmUser(as(null), noDb))?.status).toBe(401);
    expect(await requireLlmUser(as(null), { cloudflare: { env: {} } })).toBeNull();
  });

  it('with D1: null for an active user, 403 when disabled, 401 without identity', async () => {
    expect(await requireLlmUser(as('erik'), c)).toBeNull();
    await set("UPDATE users SET status = 'disabled'");
    expect((await requireLlmUser(as('erik'), c))?.status).toBe(403);
    expect((await requireLlmUser(as(null), c))?.status).toBe(401);
  });
});
