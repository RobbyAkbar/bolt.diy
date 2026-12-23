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

/** The automatic first clone of a project (see `afterLoad`): running, or how it failed. */
export const autoClone = atom<{ id: string; running: boolean; failure?: Extract<RepoOpResult, { ok: false }> } | null>(
  null,
);

/** Project ids already cloned or refreshed automatically in this page load: each happens once. */
const cloneTried = new Set<string>();
const prRefreshed = new Set<string>();

/** The project the stored view belongs to. */
let loadedFor: string | undefined;

const url = (id: string) => `/api/projects/${encodeURIComponent(id)}/repo`;

export async function loadRepo(): Promise<void> {
  const id = currentProject.get()?.id;

  if (!id) {
    repoState.set(null);

    return;
  }

  // Never show another project's view, not even while this one loads or if it fails.
  if (loadedFor !== id) {
    repoState.set(null);
  }

  const { ok, body } = await request('GET', url(id));

  // The project may have changed while the request was in flight.
  if (currentProject.get()?.id === id) {
    loadedFor = ok ? id : undefined;
    repoState.set(ok ? body : null);

    if (ok) {
      afterLoad(id, body);
    }
  }
}

/** A repository project held here gets its code before anything else writes to it; an open merge request is refreshed. */
function afterLoad(id: string, view: RepoView) {
  if (view.connected && view.canPublish && view.git?.initialized === false && currentProject.get()?.held === true) {
    if (!cloneTried.has(id)) {
      cloneTried.add(id);
      autoClone.set({ id, running: true });
      void repoOp('clone').then(async (result) => {
        autoClone.set(result.ok ? { id, running: false } : { id, running: false, failure: result });

        if (result.ok) {
          // The copy bypasses the file watcher.
          const { workbenchStore } = await import('~/lib/stores/workbench');
          workbenchStore.loadTree().catch(() => undefined);
        }
      });
    }

    return;
  }

  if (view.pr?.state === 'open' && view.git && !prRefreshed.has(id)) {
    prRefreshed.add(id);
    void repoOp('refresh-pr');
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

  const open = currentProject.get();

  // The op succeeded, but its view belongs to a project that is no longer open.
  if (open?.id !== id) {
    return { ok: true };
  }

  repoState.set(res.body);
  loadedFor = id;

  // The chat guard reads the open project's work branch.
  if (open.workBranch !== res.body.workBranch) {
    currentProject.set({ ...open, workBranch: res.body.workBranch });
  }

  await loadSavePoints().catch((e) => console.warn('Reloading save points failed', e));

  return { ok: true };
}

export const repoOp = (op: RepoOp) => post({ op });

export const publishRepo = (title: string, description: string) => post({ op: 'publish', title, description });
