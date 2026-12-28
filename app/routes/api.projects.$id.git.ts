import type { ActionFunctionArgs, LoaderFunctionArgs } from 'react-router';
import { describeSave } from '~/lib/.server/git/commit-message';
import { gitAuthor } from '~/lib/.server/git/workflow';
import { readJson } from '~/lib/.server/history/http';
import { audit } from '~/lib/.server/org/audit';
import { requireWorkspaceLease, withProject, type ProjectEnv } from '~/lib/.server/projects/access';
import { callRuntime, RuntimeError } from '~/lib/.server/runtime/client';
import type { UsageContext } from '~/lib/.server/usage/identity';

const SHA = /^[0-9a-f]{7,40}$/;
const bad = (error: string) => Response.json({ error }, { status: 400 });

/** Runs one git request in the project's sandbox. Runtime 5xx/404/unreachable text never reaches the client. */
async function run(args: { context: unknown }, env: ProjectEnv, req: Record<string, unknown>) {
  try {
    const data = await callRuntime<Record<string, any>>(
      args.context as UsageContext,
      `/runtime/internal/sandboxes/${encodeURIComponent(env.project.sandboxId)}/git`,
      req,

      // Commit and restore wait for the runtime's own 90 s git deadline.
      req.op === 'commit' || req.op === 'restore' ? 100_000 : undefined,
    );

    return { data };
  } catch (e) {
    const status = e instanceof RuntimeError ? e.status : 503;

    const code = e instanceof RuntimeError ? e.body?.code : undefined;

    if (e instanceof RuntimeError && status === 409 && typeof code === 'string') {
      return { res: Response.json({ error: e.message, code }, { status: 409 }) };
    }

    if (status === 409) {
      return { res: Response.json({ error: 'Workspace is not running' }, { status: 409 }) };
    }

    if (status === 400 && e instanceof RuntimeError) {
      return { res: bad(e.message) };
    }

    // The status only: runtime text can carry internals.
    console.error('[git] runtime call failed', e instanceof RuntimeError ? e.status : 'unreachable');

    return { res: Response.json({ error: 'Runtime unavailable' }, { status: 503 }) };
  }
}

export async function loader(args: LoaderFunctionArgs) {
  return withProject(args, { need: 'read', methods: ['GET'] }, async (env) => {
    const q = new URL(args.request.url).searchParams;
    const op = q.get('op');

    let req: Record<string, unknown>;

    if (op === 'status') {
      req = { op };
    } else if (op === 'log') {
      const n = Number(q.get('limit'));
      req = Number.isInteger(n) && n >= 1 && n <= 100 ? { op, limit: n } : { op };
    } else if (op === 'show' && SHA.test(q.get('sha') ?? '')) {
      req = { op, sha: q.get('sha') };
    } else {
      return bad('invalid request');
    }

    const out = await run(args, env, req);

    return out.res ?? Response.json(out.data);
  });
}

export async function action(args: ActionFunctionArgs) {
  const body = await readJson<{ op?: unknown; message?: unknown; reason?: unknown; sha?: unknown }>(args.request).catch(
    () => null,
  );

  const op = body?.op === 'commit' || body?.op === 'restore' ? body.op : null;

  // An invalid op is checked against `read` first so non-members still get 404.
  return withProject(args, { need: op ? 'lease' : 'read', methods: ['POST'] }, async (env) => {
    if (!body || !op) {
      return bad('invalid op');
    }

    if (op === 'restore' && !(typeof body.sha === 'string' && SHA.test(body.sha))) {
      return bad('invalid sha');
    }

    // Before the code is cloned, a commit would `git init` the folder and make the clone impossible for good.
    if (env.project.repoPath && !env.project.workBranch) {
      return Response.json({ error: 'Repository code has not been taken yet', code: 'not-cloned' }, { status: 409 });
    }

    const refused = await requireWorkspaceLease(env);

    if (refused) {
      return refused;
    }

    const { user } = env;

    const author = gitAuthor(user);

    let req: Record<string, unknown>;

    if (op === 'commit') {
      const typed = typeof body.message === 'string' ? body.message.replace(/\s+/g, ' ').trim() : '';

      const message =
        typed ||
        (await describeSave(
          env,
          args.context as UsageContext,
          args.request,
          body.reason === 'agent' ? 'Titik simpan otomatis' : 'Titik simpan',
        ));
      req = { op, message: message.slice(0, 200).trim(), author };
    } else {
      req = { op, sha: body.sha, author };
    }

    const out = await run(args, env, req);

    if (out.res) {
      return out.res;
    }

    if (op === 'restore' && out.data.restored) {
      await audit(env, args.request, {
        action: 'project.restored',
        targetType: 'project',
        targetId: env.project.id,
        projectId: env.project.id,
        detail: { sha: body.sha, head: out.data.head },
      });
    }

    return Response.json(out.data);
  });
}
