import { acquireLease } from './leases';
import { activeLease, getProject, getProjectBySandbox, loadUser, type Project, type ProjectRole } from './store';
import { isServerMode, requireUser, withUser, type OrgEnv, type SessionUser } from '~/lib/.server/org/auth';
import type { UsageContext } from '~/lib/.server/usage/identity';

export type Need = 'read' | 'lease' | 'takeover' | 'manage';

export const CAN: Record<Need, ProjectRole[]> = {
  read: ['owner', 'editor', 'reviewer', 'viewer'],
  lease: ['editor', 'reviewer', 'owner'],
  takeover: ['reviewer', 'owner'],
  manage: ['owner'],
};

/** Seam S9: ids of projects with an open submission. S2 always []; S9 replaces this with a query on its submissions table. */
export const submissionSeam: { openProjectIds: (db: D1Database) => Promise<string[]> } = {
  openProjectIds: async () => [],
};

/** Shared by the single-project and list paths so both apply the same rules. */
function effectiveRole(
  user: Pick<SessionUser, 'role'>,
  memberRole: ProjectRole | null,
  hasOpenSubmission: boolean,
): ProjectRole | null {
  if (user.role === 'admin') {
    return 'owner';
  }

  if (memberRole) {
    return memberRole === 'reviewer' && user.role === 'business' ? 'editor' : memberRole;
  }

  return user.role === 'developer' && hasOpenSubmission ? 'viewer' : null;
}

export async function resolveProjectRole(
  db: D1Database,
  user: Pick<SessionUser, 'userId' | 'role'>,
  project: Project,
): Promise<ProjectRole | null> {
  if (user.role === 'admin') {
    return 'owner';
  }

  const member = await db
    .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?')
    .bind(project.id, user.userId)
    .first<{ role: ProjectRole }>();

  const open = !member && user.role === 'developer' && (await submissionSeam.openProjectIds(db)).includes(project.id);

  return effectiveRole(user, member?.role ?? null, open);
}

export type ProjectView = Omit<Project, 'blobPrefix' | 'leaseUserId' | 'leaseExpiresAt'> & {
  role: ProjectRole;
  lease: { userId: string; name: string; expiresAt: string } | null;
};

export async function toView(db: D1Database, project: Project, role: ProjectRole, now: number): Promise<ProjectView> {
  const { blobPrefix: _b, leaseUserId: _u, leaseExpiresAt: _e, ...rest } = project;
  const lease = activeLease(project, now);
  const holder = lease ? await loadUser(db, lease.userId) : null;

  return { ...rest, role, lease: lease ? { ...lease, name: holder?.name ?? lease.userId } : null };
}

export async function listProjectsFor(
  db: D1Database,
  user: SessionUser,
  opts: { archived?: boolean } = {},
): Promise<ProjectView[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM projects WHERE archived_at IS ${opts.archived ? 'NOT NULL' : 'NULL'} ORDER BY updated_at DESC, id`,
    )
    .all<Record<string, any>>();

  const members = new Map(
    (
      await db
        .prepare('SELECT project_id, role FROM project_members WHERE user_id = ?')
        .bind(user.userId)
        .all<{ project_id: string; role: ProjectRole }>()
    ).results.map((m) => [m.project_id, m.role]),
  );

  const open = new Set(user.role === 'developer' ? await submissionSeam.openProjectIds(db) : []);
  const now = Date.now();
  const views: ProjectView[] = [];

  for (const row of results) {
    const role = effectiveRole(user, members.get(row.id) ?? null, open.has(row.id));

    if (role) {
      // ponytail: one holder lookup per leased project; batch if lists grow large.
      views.push(await toView(db, (await getProject(db, row.id))!, role, now));
    }
  }

  return views;
}

export type ProjectEnv = OrgEnv & { project: Project; role: ProjectRole };

const reply = (error: string, status: number) => Response.json({ error }, { status });

export async function requireProjectRole(env: OrgEnv, projectId: string, need: Need): Promise<ProjectEnv | Response> {
  const project = await getProject(env.db, projectId);
  const role = project ? await resolveProjectRole(env.db, env.user, project) : null;

  if (!project || !role) {
    return reply('Not found', 404);
  }

  if (!CAN[need].includes(role)) {
    return reply('Forbidden', 403);
  }

  if (project.archivedAt && (need === 'lease' || need === 'takeover')) {
    return reply('Project is archived', 409);
  }

  return { ...env, project, role };
}

export function withProject(
  args: { request: Request; context: unknown; params: { id?: string } },
  opts: { need: Need; methods?: string[] },
  handler: (env: ProjectEnv) => Promise<Response>,
): Promise<Response> {
  return withUser(args, { methods: opts.methods }, async (env) => {
    const scoped = await requireProjectRole(env, args.params.id ?? '', opts.need);

    return scoped instanceof Response ? scoped : handler(scoped);
  });
}

/**
 * The one rule for writing the shared workspace: the role may hold the lease AND the caller holds it now
 * (acquired or renewed here). null = ok · 403 role · 409 archived or held by someone else.
 */
export async function requireWorkspaceLease(env: ProjectEnv): Promise<Response | null> {
  if (!CAN.lease.includes(env.role)) {
    return reply('Forbidden', 403);
  }

  if (env.project.archivedAt) {
    return reply('Project is archived', 409);
  }

  return (await acquireLease(env.db, env.project.id, env.user.userId, Date.now()))
    ? null
    : reply('Workspace is held by someone else', 409);
}

/** null = ok. Outside server mode → null. Not the holder and the lease cannot be taken → 409 { error: 'Workspace is held by someone else' }. */
export async function requireBuildLease(
  request: Request,
  context: UsageContext,
  projectId: string,
): Promise<Response | null> {
  if (!isServerMode(context)) {
    return null;
  }

  const env = await requireUser(request, context);

  if (env instanceof Response) {
    return env;
  }

  const scoped = await requireProjectRole(env, projectId, 'read');

  return scoped instanceof Response ? scoped : requireWorkspaceLease(scoped);
}

/**
 * The projectId an LLM route may hand to authorizeLlm (and so to the usage row): build needs the workspace lease,
 * anything else a role in the project. null when absent or outside server mode; a Response when refused.
 */
export async function checkedProjectId(
  request: Request,
  context: unknown,
  projectId: string | undefined,
  build: boolean,
): Promise<string | null | Response> {
  const ctx = context as UsageContext;

  if (!projectId || !isServerMode(ctx)) {
    return null;
  }

  if (build) {
    return (await requireBuildLease(request, ctx, projectId)) ?? projectId;
  }

  const env = await requireUser(request, ctx);
  const scoped = env instanceof Response ? env : await requireProjectRole(env, projectId, 'read');

  return scoped instanceof Response ? scoped : projectId;
}

export type Grant = {
  access: 'none' | 'read' | 'write';
  quotaOwner: string | null;
  retain: boolean;
  profile?: { name: string; email: string | null };
};

const PREVIEW_HOST = /^p-([0-9a-f]{16})-\d{1,5}\./;

/** The known user behind a proxy subject, or null. Never creates one. */
async function userBySubject(db: D1Database, provider: string, subject: string | undefined, admin?: UsageContext) {
  const identity = subject
    ? await db
        .prepare('SELECT user_id FROM user_identities WHERE provider = ? AND subject = ?')
        .bind(provider, subject)
        .first<{ user_id: string }>()
    : null;

  return identity ? loadUser(db, identity.user_id, admin) : null;
}

/** May `subject` open a deployed app? Every known, active user may open every app. */
export async function authorizeApp(
  db: D1Database,
  provider: string,
  subject: string | undefined,
  admin?: UsageContext,
): Promise<Grant> {
  const user = await userBySubject(db, provider, subject, admin);

  if (!subject || !user || user.status === 'disabled') {
    return { access: 'none', quotaOwner: null, retain: true };
  }

  // loadUser falls back to the user id when there is no display name; the app gets the subject instead.
  const name = user.name && user.name !== user.userId ? user.name : subject;

  return { access: 'read', quotaOwner: null, retain: true, profile: { name, email: user.email } };
}

/**
 * What the runtime service may do for `subject` in the workspace named by sandboxId or preview host.
 * Never creates a user. Quota follows the lease holder (the asker when nobody holds it).
 */
export async function authorizeWorkspace(
  db: D1Database,
  provider: string,
  query: { subject?: string; sandboxId?: string; host?: string },
  now: number,
  admin?: UsageContext,
): Promise<Grant> {
  const sandboxId = query.sandboxId ?? (query.host ? PREVIEW_HOST.exec(query.host)?.[1] : undefined);
  const project = sandboxId ? await getProjectBySandbox(db, sandboxId) : null;
  const none = (retain: boolean): Grant => ({ access: 'none', quotaOwner: null, retain });

  if (!project) {
    return none(false);
  }

  const retain = !project.archivedAt;

  const user = await userBySubject(db, provider, query.subject, admin);

  if (!retain || !user || user.status === 'disabled') {
    return none(retain);
  }

  const role = await resolveProjectRole(db, user, project);

  if (!role) {
    return none(retain);
  }

  const holder = activeLease(project, now)?.userId ?? null;

  return {
    access: CAN.lease.includes(role) && holder === user.userId ? 'write' : 'read',
    quotaOwner: holder ?? user.userId,
    retain,
  };
}
