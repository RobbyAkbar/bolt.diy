import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import {
  ciLog,
  cloneRepo,
  mergeStep,
  publish,
  refreshPr,
  repoView,
  RepoFlowError,
  startCycle,
  syncBase,
} from '~/lib/.server/git/workflow';
import { readJson } from '~/lib/.server/history/http';
import { audit } from '~/lib/.server/org/audit';
import { requireWorkspaceLease, withProject } from '~/lib/.server/projects/access';
import { getProject } from '~/lib/.server/projects/store';
import type { UsageContext } from '~/lib/.server/usage/identity';

const OPS = ['clone', 'start', 'sync', 'merge-continue', 'merge-abort', 'publish', 'refresh-pr', 'ci-log'] as const;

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
  const input = body as { title?: unknown; description?: unknown; replace?: unknown } | null;

  // An invalid op is checked against `read` first so non-members still get 404.
  return withProject(args, { need: op && op !== 'refresh-pr' ? 'lease' : 'read', methods: ['POST'] }, async (env) => {
    if (!op) {
      return Response.json({ error: 'invalid op' }, { status: 400 });
    }

    if (env.user.role === 'business' && op !== 'refresh-pr') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }

    if (!env.project.repoPath) {
      return Response.json({ error: 'Project has no repository', code: 'not-connected' }, { status: 400 });
    }

    const title = typeof input?.title === 'string' ? input.title : '';
    const description = input?.description === undefined ? '' : input.description;

    if (
      op === 'publish' &&
      (!title.trim() ||
        title.length > 200 ||
        /[\r\n]/.test(title) ||
        typeof description !== 'string' ||
        description.length > 4000)
    ) {
      return Response.json({ error: 'Invalid title or description' }, { status: 400 });
    }

    const refused = op === 'refresh-pr' ? null : await requireWorkspaceLease(env);

    if (refused) {
      return refused;
    }

    const context = args.context as UsageContext;

    try {
      let adopted = false;
      let extra = {};

      if (op === 'clone') {
        await cloneRepo(env, context, args.request, input?.replace === true);
      } else if (op === 'start') {
        await startCycle(env, context, args.request);
      } else if (op === 'sync') {
        await syncBase(env, context, args.request, 'keep');
      } else if (op === 'publish') {
        ({ adopted = false } = await publish(env, context, args.request, {
          title: title.trim(),
          description: description as string,
        }));
      } else if (op === 'refresh-pr') {
        extra = { pipeline: await refreshPr(env, context) };
      } else if (op === 'ci-log') {
        extra = { ciLog: await ciLog(env, context) };
      } else {
        await mergeStep(env, context, op);
      }

      const fresh = (await getProject(env.db, env.project.id)) ?? env.project;
      const entry = { targetType: 'project', targetId: fresh.id, projectId: fresh.id };

      if (op === 'clone') {
        await audit(env, args.request, {
          ...entry,
          action: 'project.cloned',
          detail: {
            repoPath: fresh.repoPath,
            baseBranch: fresh.baseBranch,
            ...(input?.replace === true ? { replaced: true } : {}),
          },
        });
      }

      if (op === 'clone' || op === 'start') {
        await audit(env, args.request, {
          ...entry,
          action: 'project.cycle_started',
          detail: { branch: fresh.workBranch },
        });
      }

      const view = await repoView({ ...env, project: fresh }, context);

      // The title and description sent with this request were not used: the page says so.
      return Response.json({ ...view, ...extra, ...(adopted ? { adopted } : {}) });
    } catch (e) {
      if (e instanceof RepoFlowError) {
        return fail(e);
      }

      throw e;
    }
  });
}
