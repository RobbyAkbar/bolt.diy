import { atom } from 'nanostores';
import { toast } from 'react-toastify';
import { sessionStore } from './session';
import { t } from '~/lib/i18n';
import { getProject, lease, type ProjectView } from '~/lib/persistence/serverProjects';
import { page } from '~/lib/runtime-adapter/choice';

export type OpenProject = ProjectView & { held: boolean };

export const currentProject = atom<OpenProject | undefined>(undefined);

/** undefined = a new thread or the viewer's own. */
export const threadAuthorId = atom<string | undefined>(undefined);

const HEARTBEAT_MS = 60_000;

let entering: { id: string; promise: Promise<OpenProject> } | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

function stopHeartbeat() {
  clearInterval(timer);
  timer = undefined;
}

const activeId = () => currentProject.get()?.id;

async function beat(id: string) {
  let answer;

  try {
    answer = await lease(id, 'heartbeat');
  } catch {
    return; // a failed heartbeat changes nothing; the next one retries
  }

  const open = currentProject.get();

  if (!open || open.id !== id) {
    return;
  }

  currentProject.set({ ...open, lease: answer.lease, held: answer.held });

  if (open.held && !answer.held) {
    toast.warning(t('project.lease.takenOver', { name: answer.lease?.name ?? '' }));

    // shortcut: pergantian pemegang memuat ulang halaman (terminal dan agen ikut berhenti); ganti dengan sambung-ulang langsung bila mengganggu.
    page.reload();
  }
}

async function open(id: string, authorId?: string): Promise<OpenProject> {
  const view = await getProject(id);
  const me = sessionStore.get().me?.userId;

  let held = false;
  let current = view.lease;

  if (view.role !== 'viewer' && (!view.lease || view.lease.userId === me)) {
    ({ held, lease: current } = await lease(id, 'acquire'));
  }

  const project: OpenProject = { ...view, lease: current, held };

  // Superseded while the requests were in flight (another project or leaveProject): do not resurrect this one.
  if (entering?.id !== id) {
    return project;
  }

  currentProject.set(project);
  threadAuthorId.set(authorId);
  stopHeartbeat();
  timer = setInterval(() => void beat(id), HEARTBEAT_MS);

  return project;
}

/** Once per id: the promise is memoised; another id replaces the active project and stops the old heartbeat. */
export function enterProject(projectId: string, authorId?: string): Promise<OpenProject> {
  if (entering?.id === projectId) {
    // Another thread of the same project: only the author changes.
    threadAuthorId.set(authorId);

    return entering.promise;
  }

  stopHeartbeat();

  const promise = open(projectId, authorId);
  const mine = { id: projectId, promise };
  entering = mine;

  // A failed entry is not remembered, so the next call retries.
  promise.catch(() => {
    if (entering === mine) {
      entering = undefined;
    }
  });

  return promise;
}

export function leaveProject(): void {
  entering = undefined;
  stopHeartbeat();
  currentProject.set(undefined);
  threadAuthorId.set(undefined);
}

async function change(action: 'acquire' | 'takeover') {
  const id = activeId();

  if (!id) {
    return;
  }

  const busy = (name?: string) => toast.error(t('project.lease.busy', { name: name ?? '' }));

  try {
    const answer = await lease(id, action);

    if (!answer.held) {
      busy(answer.lease?.name);
      return;
    }
  } catch {
    busy(currentProject.get()?.lease?.name);
    return;
  }

  page.reload();
}

export const startEditing = () => change('acquire');

export const takeOver = () => change('takeover');

/** i18n key of why this message may not be sent, or null. */
export function sendBlock(chatMode: 'discuss' | 'build'): string | null {
  const author = threadAuthorId.get();

  if (author && author !== sessionStore.get().me?.userId) {
    return 'project.thread.notAuthor';
  }

  const project = currentProject.get();

  return chatMode === 'build' && project && !project.held ? 'project.readonly.send' : null;
}
