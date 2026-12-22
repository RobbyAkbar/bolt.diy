/** Browser side of the save-point API (`/api/projects/<id>/git`): a git history of the sandbox workspace. */
import { atom } from 'nanostores';
import { getToolName, getToolOutput } from '~/lib/persistence/messageMigration';
import { call, jsonInit } from '~/lib/persistence/serverProjects';
import { runtimeKind } from '~/lib/runtime-adapter/choice';
import { currentProject } from '~/lib/stores/project';

export type SavePoint = { sha: string; subject: string; authorName: string; at: string };

/** null = not loaded. */
export const savePoints = atom<SavePoint[] | null>(null);

const gitUrl = (id: string) => `/api/projects/${encodeURIComponent(id)}/git`;

/** The open project's id, only where save points exist (Remote). */
const openRemoteId = () => (runtimeKind.get() === 'remote' ? currentProject.get()?.id : undefined);

export async function loadSavePoints(): Promise<void> {
  const id = openRemoteId();

  if (!id) {
    savePoints.set([]);

    return;
  }

  const { commits } = await call<{ commits: SavePoint[] }>(`${gitUrl(id)}?op=log`);

  // The project may have changed while the request was in flight.
  if (currentProject.get()?.id === id) {
    savePoints.set(commits);
  }
}

async function post<T>(body: unknown): Promise<T> {
  const id = openRemoteId();

  if (!id) {
    throw new Error('No project open on the Remote runtime');
  }

  const result = await call<T>(gitUrl(id), jsonInit('POST', body));

  // The action succeeded; a failed refresh must not make it look failed.
  await loadSavePoints().catch((error) => console.warn('Reloading save points failed', error));

  return result;
}

export async function savePoint(message?: string): Promise<boolean> {
  return (await post<{ committed: boolean }>({ op: 'commit', message, reason: 'manual' })).committed;
}

export async function restoreSavePoint(sha: string): Promise<boolean> {
  return (await post<{ restored: boolean }>({ op: 'restore', sha })).restored;
}

/** After a response: saves when it contains a passing agent_complete, the project is open on Remote and held. Never throws. */
export async function autoSavePoint(parts: unknown[] | undefined): Promise<void> {
  try {
    const done = (parts ?? []).some(
      (part) =>
        getToolName(part) === 'agent_complete' &&
        (getToolOutput(part) as { completed?: unknown } | null)?.completed === true,
    );

    if (done && openRemoteId() && currentProject.get()?.held === true) {
      await post({ op: 'commit', reason: 'agent' });
    }
  } catch (error) {
    console.warn('Automatic save point failed', error);
  }
}
