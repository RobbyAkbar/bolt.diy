/** Browser side of the repository API (`/api/projects/<id>/repo`). */
import { atom } from 'nanostores';
import { request } from '~/components/repos/api';
import { loadSavePoints } from '~/lib/savepoints/client';
import { currentProject } from '~/lib/stores/project';

// Type-only mirror of the server's RepoView (server types cannot be imported here).
export type RepoView = {
  connected: boolean;
  host: { id: string; name: string } | null;
  repoPath: string | null;
  baseBranch: string | null;
  workBranch: string | null;
  cycle: number;
  pr: { id: string; url: string; state: 'open' | 'merged' | 'closed' } | null;
  canPublish: boolean;
  git: {
    initialized: boolean;
    head: string | null;
    dirty: boolean;
    branch: string | null;
    merging: boolean;
    conflicts: string[];
  } | null;
};

export type RepoOp = 'clone' | 'start' | 'sync' | 'merge-continue' | 'merge-abort' | 'refresh-pr';
export type RepoOpResult = { ok: true } | { ok: false; code: string; error: string; extra: Record<string, unknown> };

export const repoState = atom<RepoView | null>(null);

const url = (id: string) => `/api/projects/${encodeURIComponent(id)}/repo`;

export async function loadRepo(): Promise<void> {
  const id = currentProject.get()?.id;

  if (!id) {
    repoState.set(null);

    return;
  }

  const { ok, body } = await request('GET', url(id));

  // The project may have changed while the request was in flight.
  if (ok && currentProject.get()?.id === id) {
    repoState.set(body);
  }
}

async function post(body: unknown): Promise<RepoOpResult> {
  const id = currentProject.get()?.id;

  if (!id) {
    return { ok: false, code: 'other', error: 'No project open', extra: {} };
  }

  const res = await request('POST', url(id), body);

  if (!res.ok) {
    const { error, code, ...extra } = res.body;

    return { ok: false, code: typeof code === 'string' ? code : 'other', error: String(error), extra };
  }

  repoState.set(res.body);
  await loadSavePoints().catch((e) => console.warn('Reloading save points failed', e));

  return { ok: true };
}

export const repoOp = (op: RepoOp) => post({ op });

export const publishRepo = (title: string, description: string) => post({ op: 'publish', title, description });
