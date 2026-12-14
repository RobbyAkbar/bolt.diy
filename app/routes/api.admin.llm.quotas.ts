import type { ActionFunctionArgs } from 'react-router';
import { z } from 'zod';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { deleteQuota, putQuota } from '~/lib/.server/org/llm-store';
import { listUsers } from '~/lib/.server/org/users';

const scope = z.object({ scope: z.enum(['user', 'role', 'global']), scopeId: z.string().min(1).max(256) });
const putSchema = scope.extend({ tokenLimit: z.number().int().min(0) }).strict();
const deleteSchema = scope.strict();
const ROLES = ['admin', 'developer', 'business'];

const fail = (error: string) => Response.json({ error }, { status: 400 });

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { roles: ['admin'], methods: ['PUT', 'DELETE'] }, async (env) => {
    const isPut = args.request.method === 'PUT';
    const parsed = (isPut ? putSchema : deleteSchema).safeParse(await args.request.json().catch(() => null));

    if (!parsed.success) {
      return fail('Invalid quota');
    }

    const body = parsed.data as z.infer<typeof putSchema>;
    const scopeId = body.scope === 'global' ? '*' : body.scopeId;

    if (isPut && body.scope === 'role' && !ROLES.includes(scopeId)) {
      return fail(`Unknown role: ${scopeId}`);
    }

    if (isPut && body.scope === 'user' && !(await listUsers(env.db)).some((u) => u.id === scopeId)) {
      return fail('Unknown user');
    }

    if (isPut) {
      await putQuota(env.db, { scope: body.scope, scopeId, tokenLimit: body.tokenLimit });
    } else {
      await deleteQuota(env.db, body.scope, scopeId);
    }

    await audit(env, args.request, {
      action: 'llm.quota_changed',
      detail: { scope: body.scope, scopeId, tokenLimit: isPut ? body.tokenLimit : null },
    });

    return Response.json({ ok: true });
  });
}
