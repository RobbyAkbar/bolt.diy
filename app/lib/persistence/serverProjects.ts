/**
 * Browser side of /api/projects: thin fetch wrappers. Failures throw an Error carrying the server's message and `.status`.
 */

import type { ServerChatSummary } from './serverHistory';

export type ProjectRole = 'owner' | 'editor' | 'reviewer' | 'viewer';

export type ProjectView = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  sandboxId: string;
  role: ProjectRole;
  lease: { userId: string; name: string; expiresAt: string } | null;
  archivedAt: string | null;
  updatedAt: string;

  // Git fields are optional: the server always sends them, older fixtures do not.
  kind?: 'new' | 'existing';
  registeredRepoId?: string | null;
  gitHostId?: string | null;
  repoPath?: string | null;
  baseBranch?: string | null;
  workBranch?: string | null;
  cycle?: number;
  prId?: string | null;
  prUrl?: string | null;
  prState?: 'open' | 'merged' | 'closed' | null;
  templateId?: string | null;
  templateSha?: string | null;
};

export type Member = {
  userId: string;
  role: ProjectRole;
  name: string;
  email: string | null;
  globalRole: 'admin' | 'developer' | 'business';
};

const projectPath = (id: string) => `/api/projects/${encodeURIComponent(id)}`;

export async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);

  if (!response.ok) {
    const { error, code } = (await response.json().catch(() => ({}))) as { error?: string; code?: string };
    throw Object.assign(new Error(error || `Project request failed (${response.status})`), {
      status: response.status,
      code,
    });
  }

  return response.json() as Promise<T>;
}

export const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export const listProjects = () => call<ProjectView[]>('/api/projects');

export const createProject = (name: string, registeredRepoId?: string) =>
  call<ProjectView>('/api/projects', jsonInit('POST', { name, ...(registeredRepoId ? { registeredRepoId } : {}) }));

export const getProject = (id: string) => call<ProjectView>(projectPath(id));

export async function archiveProject(id: string): Promise<void> {
  await call(projectPath(id), { method: 'DELETE' });
}

export const listThreads = (id: string) => call<ServerChatSummary[]>(`${projectPath(id)}/threads`);

export const lease = (id: string, action: 'acquire' | 'heartbeat' | 'release' | 'takeover') =>
  call<{ held: boolean; lease: ProjectView['lease'] }>(`${projectPath(id)}/lease`, jsonInit('POST', { action }));

export const listMembers = (id: string, q?: string) =>
  call<{ members: Member[]; candidates?: Omit<Member, 'role'>[] }>(
    `${projectPath(id)}/members${q === undefined ? '' : `?q=${encodeURIComponent(q)}`}`,
  );

export const setMember = (id: string, userId: string, role: ProjectRole) =>
  call<Member>(`${projectPath(id)}/members/${encodeURIComponent(userId)}`, jsonInit('PUT', { role }));

export async function removeMember(id: string, userId: string): Promise<void> {
  await call(`${projectPath(id)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' });
}
