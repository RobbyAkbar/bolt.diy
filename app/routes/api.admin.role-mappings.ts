import type { ActionFunctionArgs } from 'react-router';
import { audit } from '~/lib/.server/org/audit';
import { withUser, type Role } from '~/lib/.server/org/auth';
import { replaceRoleMappings } from '~/lib/.server/org/users';

const fail = (error: string) => Response.json({ error }, { status: 400 });
const ROLES = ['admin', 'developer', 'business'];
const MAX_MAPPINGS = 200;

function validate(input: unknown): { group: string; role: Role }[] | string {
  if (!Array.isArray(input)) {
    return 'mappings must be an array';
  }

  if (input.length > MAX_MAPPINGS) {
    return 'Too many mappings';
  }

  const seen = new Set<string>();
  const out: { group: string; role: Role }[] = [];

  for (const item of input) {
    if (!item || typeof item !== 'object') {
      return 'Invalid mapping';
    }

    const { group, role } = item as { group?: unknown; role?: unknown };
    const name = typeof group === 'string' ? group.trim() : '';

    if (!name) {
      return 'Group name is required';
    }

    if (name.length > 200) {
      return 'Group name is too long';
    }

    if (/[,=]/.test(name)) {
      return 'Group names cannot contain "," or "=". Configure the identity provider to send group names, not DNs.';
    }

    if (typeof role !== 'string' || !ROLES.includes(role)) {
      return `Unknown role: ${String(role)}`;
    }

    if (seen.has(name)) {
      return `Duplicate group: ${name}`;
    }

    seen.add(name);
    out.push({ group: name, role: role as Role });
  }

  return out;
}

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['PUT'] }, async (env) => {
    const body: unknown = await args.request.json().catch(() => null);

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return fail('Invalid JSON body');
    }

    const mappings = validate((body as { mappings?: unknown }).mappings);

    if (typeof mappings === 'string') {
      return fail(mappings);
    }

    await replaceRoleMappings(env.db, mappings);
    await audit(env, args.request, { action: 'role_mapping.changed', detail: { count: mappings.length } });

    return Response.json({ ok: true });
  });
}
