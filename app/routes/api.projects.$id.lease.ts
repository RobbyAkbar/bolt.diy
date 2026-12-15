import type { ActionFunctionArgs } from 'react-router';
import { readJson } from '~/lib/.server/history/http';
import { audit } from '~/lib/.server/org/audit';
import { CAN, withProject, toView, type Need } from '~/lib/.server/projects/access';
import { acquireLease, heartbeatLease, releaseLease, takeoverLease } from '~/lib/.server/projects/leases';
import { getProject } from '~/lib/.server/projects/store';

const NEED: Record<string, Need> = { acquire: 'lease', heartbeat: 'read', release: 'lease', takeover: 'takeover' };

export async function action(args: ActionFunctionArgs) {
  // Read before the project check (the need depends on it), so a missing or oversized body is just an invalid action.
  const body = await readJson<{ action?: unknown }>(args.request).catch(() => null);
  const act = typeof body?.action === 'string' && Object.hasOwn(NEED, body.action) ? body.action : null;

  // An invalid action is checked against `read` first so non-members still get 404, not a body-dependent answer.
  return withProject(args, { need: act ? NEED[act] : 'read', methods: ['POST'] }, async (env) => {
    if (!act) {
      return Response.json({ error: 'invalid action' }, { status: 400 });
    }

    const { db, user, project } = env;
    const now = Date.now();

    let held = false;

    if (act === 'acquire') {
      held = (await acquireLease(db, project.id, user.userId, now)) !== null;
    } else if (act === 'heartbeat') {
      // Anyone may ask (read), but only a role that may hold the workspace keeps it alive.
      held = CAN.lease.includes(env.role) && (await heartbeatLease(db, project.id, user.userId, now)) !== null;
    } else if (act === 'release') {
      await releaseLease(db, project.id, user.userId);
    } else {
      const { previous } = await takeoverLease(db, project.id, user.userId, now);
      held = true;

      if (previous !== null) {
        await audit(env, args.request, {
          action: 'project.lease_takeover',
          targetType: 'project',
          targetId: project.id,
          projectId: project.id,
          detail: { from: previous },
        });
      }
    }

    // Re-read so the view reflects the post-write state (including a holder other than the caller).
    const fresh = (await getProject(db, project.id))!;

    return Response.json({ held, lease: (await toView(db, fresh, env.role, now)).lease });
  });
}
