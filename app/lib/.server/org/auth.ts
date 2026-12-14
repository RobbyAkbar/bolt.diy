import { audit } from './audit';
import { PayloadTooLargeError } from '~/lib/.server/history/chats';
import { resolveUserId } from '~/lib/.server/history/users';
import { getAuthHeaderName, getRequestUser, readEnv, type UsageContext } from '~/lib/.server/usage/identity';
import { isAllowedOrigin } from '~/lib/security';

export type Role = 'admin' | 'developer' | 'business';

export type SessionUser = {
  userId: string;
  subject: string;
  name: string;
  email: string | null;
  role: Role;
  groups: string[];
};

export type OrgEnv = { db: D1Database; blobs: R2Bucket; userId: string; user: SessionUser };

const RANK: Record<Role, number> = { business: 0, developer: 1, admin: 2 };
const STALE_MS = 5 * 60 * 1000;

const asRole = (value: unknown): Role | null =>
  value === 'admin' || value === 'developer' || value === 'business' ? value : null;

const reply = (error: string, status: number) => Response.json({ error }, { status });

/** Server mode = identity header configured AND both bindings present. */
export function isServerMode(context: UsageContext): boolean {
  const env = context.cloudflare?.env;
  return !!getAuthHeaderName(context) && !!env?.USAGE_DB && !!env?.HISTORY_BLOBS;
}

type UserRow = {
  display_name: string | null;
  email: string | null;
  role: string | null;
  role_source: string | null;
  status: string | null;
  last_seen_at: string | null;
};

/** ADMIN_USERS match: by subject, or by email only when it contains `@`. Case-insensitive. */
export function matchesAdminUsers(context: UsageContext, subject: string, email: string | null): boolean {
  const admins = (readEnv(context, 'ADMIN_USERS') ?? '')
    .split(',')
    .map((a) => a.trim().toLowerCase())
    .filter(Boolean);

  return (
    admins.includes(subject.toLowerCase()) || (!!email && email.includes('@') && admins.includes(email.toLowerCase()))
  );
}

/* Applies only if role_source is still what was read: a concurrent admin change (manual) is never reverted. */
async function writeRole(db: D1Database, userId: string, stored: { role: Role; source: string }, read: string | null) {
  await db
    .prepare('UPDATE users SET role = ?, role_source = ? WHERE id = ? AND role_source IS ?')
    .bind(stored.role, stored.source, userId, read)
    .run();
}

/** 404 outside server mode · 401 without identity header · 403 `Account disabled`. */
export async function requireUser(request: Request, context: UsageContext): Promise<OrgEnv | Response> {
  if (!isServerMode(context)) {
    return reply('Not found', 404);
  }

  const subject = getRequestUser(request, context);

  if (!subject) {
    return reply('Authentication required', 401);
  }

  const db = context.cloudflare!.env!.USAGE_DB!;
  const blobs = context.cloudflare!.env!.HISTORY_BLOBS!;
  const provider = readEnv(context, 'AUTH_PROVIDER')?.trim().toLowerCase() || 'basic';
  const userId = await resolveUserId(db, provider, subject);

  const header = (name: string) => request.headers.get(name)?.trim() || null;

  // A proxy that vouches for the subject only (anything but oidc, fail closed) cannot be trusted for profile headers: clients can send them.
  const trustProfile = provider === 'oidc';
  const name = (trustProfile && header('X-Auth-Name')) || subject;
  const email = trustProfile ? header('X-Auth-Email') : null;

  const groups = (trustProfile ? (request.headers.get('X-Auth-Groups') ?? '') : '')
    .split(',')
    .map((g) => g.trim())
    .filter(Boolean);

  const select = () =>
    db
      .prepare('SELECT display_name, email, role, role_source, status, last_seen_at FROM users WHERE id = ?')
      .bind(userId)
      .first<UserRow>();

  let row = await select();

  if (!row) {
    // Repairs an identity whose users row was never written (crash between the two inserts).
    await db
      .prepare('INSERT OR IGNORE INTO users (id, created_at) VALUES (?, ?)')
      .bind(userId, new Date().toISOString())
      .run();
    row = await select();
  }

  if (row?.status === 'disabled') {
    return reply('Account disabled', 403);
  }

  const isBootstrapAdmin = matchesAdminUsers(context, subject, email);

  let role: Role = 'business';
  let source = 'default';

  if (row?.role_source === 'manual') {
    role = asRole(row.role) ?? 'business';
    source = 'manual';
  } else if (groups.length > 0) {
    const mappings = (await db.prepare('SELECT grp, role FROM role_mappings').all<{ grp: string; role: string }>())
      .results;

    for (const { grp, role: mapped } of mappings) {
      const candidate = asRole(mapped);

      // Exact match per comma-separated piece: never substring or prefix.
      if (candidate && groups.includes(grp) && (source !== 'group' || RANK[candidate] > RANK[role])) {
        role = candidate;
        source = 'group';
      }
    }
  }

  // The row keeps the role computed before the ADMIN_USERS override: that is an env var, not a stored fact.
  const stored = { role, source };

  if (isBootstrapAdmin) {
    role = 'admin';
  }

  const now = new Date();

  const roleChanged = row?.role !== stored.role || row?.role_source !== stored.source;
  const changed = row?.display_name !== name || row?.email !== email || roleChanged;

  const stale = !row?.last_seen_at || now.getTime() - Date.parse(row.last_seen_at) > STALE_MS;
  const user: SessionUser = { userId, subject, name, email, role, groups };

  if (changed || stale) {
    const profile = 'SET display_name = ?, email = ?, last_seen_at = ?';
    const values = [name, email, now.toISOString(), userId];

    if (!row?.last_seen_at) {
      const first = await db
        .prepare(`UPDATE users ${profile} WHERE id = ? AND last_seen_at IS NULL`)
        .bind(...values)
        .run();

      // Only the request whose UPDATE flips last_seen_at from NULL is the first login.
      if (first.meta.changes === 1) {
        if (roleChanged) {
          await writeRole(db, userId, stored, row?.role_source ?? null);
        }

        await audit({ db, user }, request, { action: 'user.first_login', targetType: 'user', targetId: userId });

        return { db, blobs, userId, user };
      }
    }

    await db
      .prepare(`UPDATE users ${profile} WHERE id = ?`)
      .bind(...values)
      .run();

    if (roleChanged) {
      await writeRole(db, userId, stored, row?.role_source ?? null);
    }
  }

  return { db, blobs, userId, user };
}

/** Like requireUser, plus 403 `Forbidden` (and an `access.denied` audit row) when the role is not in `roles`. */
export async function requireRole(
  request: Request,
  context: UsageContext,
  ...roles: Role[]
): Promise<OrgEnv | Response> {
  const env = await requireUser(request, context);

  if (env instanceof Response || roles.includes(env.user.role)) {
    return env;
  }

  await audit(env, request, {
    action: 'access.denied',
    detail: { path: new URL(request.url).pathname, required: roles },
  });

  return reply('Forbidden', 403);
}

/** For admin page loaders: throws the 404/401/403 Response instead of returning it. */
export async function requireAdminPage(request: Request, context: UsageContext): Promise<OrgEnv> {
  const env = await requireRole(request, context, 'admin');

  if (env instanceof Response) {
    throw env;
  }

  return env;
}

/** Route wrapper: Origin check, method check, auth/role, `Cache-Control: no-store`, error mapping like withHistory. */
export async function withUser(
  args: { request: Request; context: unknown },
  opts: { roles?: Role[]; methods?: string[] },
  handler: (env: OrgEnv) => Promise<Response>,
): Promise<Response> {
  const { request } = args;
  const context = args.context as UsageContext;

  const noStore = (res: Response) => {
    const out = new Response(res.body, res);
    out.headers.set('Cache-Control', 'no-store');

    return out;
  };

  if (
    !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
    request.headers.has('origin') &&
    !isAllowedOrigin(request)
  ) {
    return noStore(reply('Origin not allowed', 403));
  }

  if (opts.methods && !opts.methods.includes(request.method)) {
    return noStore(reply('Method not allowed', 405));
  }

  const env = opts.roles?.length
    ? await requireRole(request, context, ...opts.roles)
    : await requireUser(request, context);

  if (env instanceof Response) {
    return noStore(env);
  }

  try {
    return noStore(await handler(env));
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return noStore(reply('Chat too large to save to server.', 413));
    }

    if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) {
      return noStore(reply('conflict, retry', 409));
    }

    throw error;
  }
}
