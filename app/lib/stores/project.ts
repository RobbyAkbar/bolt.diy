import { atom } from 'nanostores';
import { toast } from 'react-toastify';
import { sessionStore } from './session';
import type { ChatMode } from '~/lib/common/chat-mode';
import { LEASE_HEARTBEAT_MS, LEASE_TTL_MS } from '~/lib/common/projectLease';
import { t } from '~/lib/i18n';
import { getProject, lease, type ProjectView } from '~/lib/persistence/serverProjects';
import { page, runtimeKind } from '~/lib/runtime-adapter/choice';

export type OpenProject = ProjectView & { held: boolean };

export const currentProject = atom<OpenProject | undefined>(undefined);

/** undefined = a new thread or the viewer's own. */
export const threadAuthorId = atom<string | undefined>(undefined);

let entering: { id: string; promise: Promise<OpenProject> } | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let wake: (() => void) | undefined;

/** When a request that the server answered `held: true` was sent; undefined until this tab has held the lease. */
let confirmedAt: number | undefined;

/** Held, and confirmed by the server within the lease TTL: a tab that slept may have lost it in the meantime. */
export function holdsLease(): boolean {
  return Boolean(currentProject.get()?.held) && (confirmedAt === undefined || Date.now() - confirmedAt <= LEASE_TTL_MS);
}

function stopHeartbeat() {
  clearInterval(timer);
  timer = undefined;

  if (wake) {
    document.removeEventListener('visibilitychange', wake);
    window.removeEventListener('online', wake);
    wake = undefined;
  }
}

function startHeartbeat(id: string) {
  stopHeartbeat();
  timer = setInterval(() => void beat(id), LEASE_HEARTBEAT_MS);

  if (typeof document === 'undefined') {
    return; // no page to wake (server render, node tests)
  }

  // A resumed laptop or a restored network confirms the lease at once instead of at the next tick.
  wake = () => {
    if (document.visibilityState === 'visible') {
      void beat(id);
    }
  };
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('online', wake);
}

const activeId = () => currentProject.get()?.id;

async function beat(id: string) {
  const sent = Date.now();
  const confirmed = holdsLease();

  let answer;

  try {
    answer = await lease(id, 'heartbeat');
  } catch (error) {
    const status = (error as { status?: number }).status ?? 0;
    const open = currentProject.get();

    // Session gone, member removed or project archived: final. A network failure changes nothing; the next one retries.
    if (status >= 400 && status < 500 && open?.id === id) {
      currentProject.set({ ...open, held: false });
    }

    return;
  }

  const open = currentProject.get();

  if (!open || open.id !== id) {
    return;
  }

  if (answer.held && !confirmed) {
    // Regained after a gap: another holder may have written meanwhile, so the workspace is reloaded before any write.
    currentProject.set({ ...open, lease: answer.lease, held: false });
    page.reload();

    return;
  }

  if (answer.held) {
    confirmedAt = sent;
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
    const sent = Date.now();
    ({ held, lease: current } = await lease(id, 'acquire'));
    confirmedAt = held ? sent : confirmedAt;
  }

  const project: OpenProject = { ...view, lease: current, held };

  // Superseded while the requests were in flight (another project or leaveProject): do not resurrect this one.
  if (entering?.id !== id) {
    return project;
  }

  currentProject.set(project);
  threadAuthorId.set(authorId);
  startHeartbeat(id);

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
export function sendBlock(chatMode: ChatMode): string | null {
  const author = threadAuthorId.get();

  if (author && author !== sessionStore.get().me?.userId) {
    return 'project.thread.notAuthor';
  }

  const project = currentProject.get();

  // The code exists only in the sandbox: on WebContainer the model would write into an empty folder that is never sent.
  if (chatMode !== 'discuss' && project?.repoPath && runtimeKind.get() !== 'remote') {
    return 'repo.chat.webcontainer';
  }

  // Any write before the clone would make the repository impossible to clone into the workspace; discussing writes nothing.
  if (chatMode !== 'discuss' && project?.repoPath && !project.workBranch) {
    return 'repo.chat.blocked';
  }

  // The template replaces the workspace's files, so nothing is written before it is there.
  if (chatMode !== 'discuss' && project?.templateId && !project.templateSha) {
    return 'template.chat.blocked';
  }

  return chatMode !== 'discuss' && project && !holdsLease() ? 'project.readonly.send' : null;
}
