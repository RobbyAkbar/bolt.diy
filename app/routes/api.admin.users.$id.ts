import type { ActionFunctionArgs } from 'react-router';
import { audit } from '~/lib/.server/org/audit';
import { matchesAdminUsers, withUser } from '~/lib/.server/org/auth';
import { listUsers, setUserRole, setUserStatus } from '~/lib/.server/org/users';
import type { UsageContext } from '~/lib/.server/usage/identity';

const fail = (error: string, status = 400) => Response.json({ error }, { status });
const ROLES = ['admin', 'developer', 'business'] as const;
const STATUSES = ['active', 'disabled'] as const;

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['PATCH'] }, async (env) => {
    const id = args.params.id ?? '';
    const body: unknown = await args.request.json().catch(() => null);

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return fail('Invalid JSON body');
    }

    const { role, status } = body as { role?: unknown; status?: unknown };
    const hasRole = role !== undefined;
    const hasStatus = status !== undefined;

    if (!hasRole && !hasStatus) {
      return fail('Provide role or status');
    }

    if (hasRole && role !== null && !ROLES.includes(role as (typeof ROLES)[number])) {
      return fail(`Unknown role: ${String(role)}`);
    }

    if (hasStatus && !STATUSES.includes(status as (typeof STATUSES)[number])) {
      return fail(`Unknown status: ${String(status)}`);
    }

    // Compared against the effective identity (SessionUser.userId), as ADMIN_USERS admins are admin only there.
    if (id === env.user.userId) {
      return fail('You cannot demote or disable your own account');
    }

    // requireUser refuses a disabled account before the ADMIN_USERS override: disabling the break-glass list would lock it out.
    if (status === 'disabled') {
      const target = (await listUsers(env.db)).find((u) => u.id === id);

      if (target && matchesAdminUsers(args.context as UsageContext, target.subject, target.email)) {
        return fail('This account is listed in ADMIN_USERS and cannot be disabled here');
      }
    }

    const user = { db: env.db, user: env.user };
    const entry = { targetType: 'user', targetId: id };

    if (hasRole) {
      const changed = await setUserRole(env.db, id, role as (typeof ROLES)[number] | null);

      if (!changed) {
        return fail('User not found', 404);
      }

      await audit(user, args.request, { ...entry, action: 'user.role_changed', detail: changed });
    }

    if (hasStatus) {
      if (!(await setUserStatus(env.db, id, status as (typeof STATUSES)[number]))) {
        return fail('User not found', 404);
      }

      await audit(user, args.request, { ...entry, action: 'user.status_changed', detail: { status } });
    }

    return Response.json({ ok: true });
  });
}
