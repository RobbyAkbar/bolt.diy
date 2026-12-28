import type { ActionFunctionArgs } from 'react-router';
import { z } from 'zod';
import { resolveGitAuth } from '~/lib/.server/git/auth';
import { hostClient } from '~/lib/.server/git/hosts';
import { deleteRegisteredRepo, getRegisteredRepo, updateRegisteredRepo } from '~/lib/.server/git/repos';
import { getGitHost } from '~/lib/.server/git/store';
import { readJson } from '~/lib/.server/history/http';
import { audit } from '~/lib/.server/org/audit';
import { withUser } from '~/lib/.server/org/auth';
import { loadMasterKey } from '~/lib/.server/settings/crypto';
import type { UsageContext } from '~/lib/.server/usage/identity';

const putSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: z.string().max(500).nullable(),
    audience: z.enum(['business', 'developer', 'all']),
    status: z.enum(['draft', 'active', 'hidden']),
  })
  .partial()
  .strict();

const fail = (error: string, status = 400, extra: Record<string, unknown> = {}) =>
  Response.json({ error, ...extra }, { status });

export async function action(args: ActionFunctionArgs) {
  return withUser(args, { roles: ['admin', 'developer'], methods: ['PUT', 'DELETE'] }, async (env) => {
    const id = args.params.id ?? '';

    if (args.request.method === 'DELETE') {
      if (env.user.role !== 'admin') {
        return fail('Forbidden', 403);
      }

      const res = await deleteRegisteredRepo(env.db, id);

      if (res === 'missing') {
        return fail('Not found', 404);
      }

      if (res === 'in-use') {
        return fail('Repository is in use', 409);
      }

      await audit(env, args.request, { action: 'repo.deleted', targetType: 'registered_repo', targetId: id });

      return new Response(null, { status: 204 });
    }

    const parsed = putSchema.safeParse(await readJson<unknown>(args.request));

    if (!parsed.success) {
      return fail('Invalid repository');
    }

    const repo = await getRegisteredRepo(env.db, id);

    if (!repo) {
      return fail('Not found', 404);
    }

    if (parsed.data.status === 'active') {
      const context = args.context as UsageContext;
      const mk = await loadMasterKey(context);
      const host = mk ? await getGitHost(env.db, repo.gitHostId, mk) : null;
      const auth = host ? await resolveGitAuth(env, context, host, 'read') : null;

      if (!host || !auth) {
        return fail('The host has no usable service token', 409);
      }

      let file: string | null;

      try {
        file = await hostClient(host, auth.token).readFile(repo.repoPath, repo.baseBranch, '.rakit/run.json');
      } catch {
        return fail('Git host request failed', 502);
      }

      if (file === null) {
        return fail('Repository has no .rakit/run.json on its base branch', 409, { code: 'not-onboarded' });
      }
    }

    const updated = (await updateRegisteredRepo(env.db, id, parsed.data))!;

    await audit(env, args.request, {
      action: 'repo.updated',
      targetType: 'registered_repo',
      targetId: id,
      detail: { status: updated.status, audience: updated.audience },
    });

    return Response.json(updated);
  });
}
