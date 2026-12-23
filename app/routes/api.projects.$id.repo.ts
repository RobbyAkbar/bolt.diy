import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { cloneRepo, mergeStep, repoView, RepoFlowError, startCycle, syncBase } from '~/lib/.server/git/workflow';
import { readJson } from '~/lib/.server/history/http';
import { audit } from '~/lib/.server/org/audit';
import { requireWorkspaceLease, withProject } from '~/lib/.server/projects/access';
import { getProject } from '~/lib/.server/projects/store';
import type { UsageContext } from '~/lib/.server/usage/identity';

const OPS = ['clone', 'start', 'sync', 'merge-continue', 'merge-abort'] as const;

const fail = (e: RepoFlowError) => Response.json({ error: e.message, code: e.code, ...e.extra }, { status: e.status });

export async function loader(args: LoaderFunctionArgs) {
  return withProject(args, { need: 'read', methods: ['GET'] }, async (env) => {
    try {
      return Response.json(await repoView(env, args.context as UsageContext));
    } catch (e) {
      if (e instanceof RepoFlowError) {
        return fail(e);
      }

      throw e;
    }
  });
}

export async function action(args: ActionFunctionArgs) {
  const body = await readJson<{ op?: unknown }>(args.request).catch(() => null);
  const op = OPS.find((o) => o === body?.op);

  // An invalid op is checked against `read` first so non-members still get 404.
  return withProject(args, { need: op ? 'lease' : 'read', methods: ['POST'] }, async (env) => {
    if (!op) {
      return Response.json({ error: 'invalid op' }, { status: 400 });
    }

    if (env.user.role === 'business') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (!env.project.repoPath) {
      return Response.json({ error: 'Project has no repository', code: 'not-connected' }, { status: 400 });
    }

    const refused = await requireWorkspaceLease(env);

    if (refused) {
      return refused;
    }

    const context = args.context as UsageContext;

    try {
      if (op === 'clone') {
        await cloneRepo(env, context);
      } else if (op === 'start') {
        await startCycle(env, context);
      } else if (op === 'sync') {
        await syncBase(env, context, 'keep');
      } else {
        await mergeStep(env, context, op);
      }

      const fresh = (await getProject(env.db, env.project.id)) ?? env.project;
      const entry = { targetType: 'project', targetId: fresh.id, projectId: fresh.id };

      if (op === 'clone') {
        await audit(env, args.request, {
          ...entry,
          action: 'project.cloned',
          detail: { repoPath: fresh.repoPath, baseBranch: fresh.baseBranch },
        });
      }

      if (op === 'clone' || op === 'start') {
        await audit(env, args.request, {
          ...entry,
          action: 'project.cycle_started',
          detail: { branch: fresh.workBranch },
        });
      }

      return Response.json(await repoView({ ...env, project: fresh }, context));
    } catch (e) {
      if (e instanceof RepoFlowError) {
        return fail(e);
      }

      throw e;
    }
  });
}
