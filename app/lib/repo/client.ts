/** Browser side of the repository API (`/api/projects/<id>/repo`). */
import { atom } from 'nanostores';
import { request } from '~/components/repos/api';
import type { AgentTaskResult } from '~/lib/agent-tasks/client';
import type { ChatMode } from '~/lib/common/chat-mode';
import { t } from '~/lib/i18n';
import { loadSavePoints } from '~/lib/savepoints/client';
import { currentProject, sendBlock } from '~/lib/stores/project';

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
export type RepoOpResult =
  { ok: true; adopted?: true } | { ok: false; code: string; error: string; extra: Record<string, unknown> };

export type PipelineView = {
  state: 'running' | 'passed' | 'failed' | 'stopped' | 'unknown';
  url: string | null;
  failedJobs: string[];
};
export type CiLog = { jobs: { name: string; stage: string; tail: string }[]; error: string | null };

export const repoState = atom<RepoView | null>(null);

/** The pipeline last read for a project; kept across other ops, dropped when a send succeeds or the project changes. */
export const pipelineState = atom<{ projectId: string; pipeline: PipelineView | null } | null>(null);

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

  const last = pipelineState.get();

  if (last && last.projectId !== id) {
    // So that its open request is read again when it is opened again.
    prRefreshed.delete(last.projectId);
    pipelineState.set(null);
  }

  const { ok, body } = await request('GET', url(id));

  // The project may have changed while the request was in flight.
  if (currentProject.get()?.id === id) {
    loadedFor = ok ? id : undefined;
    repoState.set(ok ? body : null);

    if (ok) {
      syncWorkBranch(body);
      afterLoad(id, body);
    }
  }
}

/** The chat guard reads the open project's work branch; the code may have been taken in another browser. */
function syncWorkBranch(view: RepoView) {
  const open = currentProject.get();

  if (!open || open.workBranch === view.workBranch) {
    return;
  }

  currentProject.set({ ...open, workBranch: view.workBranch });

  if (!open.workBranch) {
    // The clone's copy bypassed this page's file watcher.
    void import('~/lib/stores/workbench').then(({ workbenchStore }) =>
      workbenchStore.loadTree().catch(() => undefined),
    );
  }
}

/** `sendBlock`, after one fresh look at the repository when the block is the missing clone. */
export async function freshSendBlock(chatMode: ChatMode): Promise<string | null> {
  if (sendBlock(chatMode) === 'repo.chat.blocked') {
    await loadRepo().catch(() => undefined);
  }

  return sendBlock(chatMode);
}

/** A repository project held here gets its code before anything else writes to it; an open merge request is refreshed. */
function afterLoad(id: string, view: RepoView) {
  // Only before any work branch: a project that had its code gets its files back from its snapshot, not from a clone.
  if (
    view.connected &&
    view.canPublish &&
    !view.workBranch &&
    view.git?.initialized === false &&
    currentProject.get()?.held === true
  ) {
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

type PostResult = Extract<RepoOpResult, { ok: false }> | { ok: true; adopted?: true; ciLog?: CiLog };

async function post(body: { op: string } & Record<string, unknown>): Promise<PostResult> {
  const id = currentProject.get()?.id;

  if (!id) {
    return { ok: false, code: 'other', error: 'No project open', extra: {} };
  }

  if (body.op === 'clone') {
    // A clone asked for by hand is not repeated by the automatic one.
    cloneTried.add(id);
  }

  const res = await request('POST', url(id), body);

  if (!res.ok) {
    const { error, code, ...extra } = res.body;

    // A failed op may still have changed the repository (a merge left open, a clone half done): show what is there.
    const before = repoState.get();
    await loadRepo().catch(() => undefined);

    // If that look fails too, the section keeps what it showed, so the error stays visible.
    if (!repoState.get() && before && currentProject.get()?.id === id) {
      repoState.set(before);
      loadedFor = id;
    }

    return { ok: false, code: typeof code === 'string' ? code : 'other', error: String(error), extra };
  }

  if (body.op === 'publish' && pipelineState.get()?.projectId === id) {
    pipelineState.set(null);
  }

  const open = currentProject.get();

  // The op succeeded, but its view belongs to a project that is no longer open.
  if (open?.id !== id) {
    return { ok: true };
  }

  // `adopted`, `pipeline` and `ciLog` are about this op, not part of the view.
  const { adopted, pipeline, ciLog, ...view } = res.body;

  if (pipeline !== undefined) {
    pipelineState.set({ projectId: id, pipeline });
  }

  repoState.set(view);
  loadedFor = id;

  // The chat guard reads the open project's work branch. (The caller reloads the file tree itself.)
  if (open.workBranch !== res.body.workBranch) {
    currentProject.set({ ...open, workBranch: res.body.workBranch });
  }

  await loadSavePoints().catch((e) => console.warn('Reloading save points failed', e));

  return { ok: true, ...(adopted === true && { adopted }), ...(ciLog && { ciLog }) };
}

export const repoOp = (op: RepoOp) => post({ op });

/** Empties the workspace, then takes the code: the way out of a clone refused as `not-empty`. */
export const cloneReplacing = () => post({ op: 'clone', replace: true });

export const publishRepo = (title: string, description: string) => post({ op: 'publish', title, description });

export async function fetchCiLog(): Promise<{ ok: true; log: CiLog } | Extract<RepoOpResult, { ok: false }>> {
  const id = currentProject.get()?.id;
  const result = await post({ op: 'ci-log' });

  if (!result.ok) {
    return result;
  }

  // A log must never reach another project's chat.
  if (!result.ciLog || currentProject.get()?.id !== id) {
    return { ok: false, code: 'other', error: 'The project changed', extra: {} };
  }

  return { ok: true, log: result.ciLog };
}

/** An agent task as an op result, so `run()` in RepoSection shows it like any other. */
export function taskResult(r: AgentTaskResult): RepoOpResult {
  if (r.sent) {
    return { ok: true };
  }

  const error = r.reason === 'blocked' ? t(r.blockKey) : r.reason;

  return { ok: false, code: `task-${r.reason}`, error, extra: {} };
}
