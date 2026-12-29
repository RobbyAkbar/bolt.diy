import { useStore } from '@nanostores/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { toast } from 'react-toastify';
import { ConfirmationDialog } from '~/components/ui/Dialog';
import { t } from '~/lib/i18n';
import { db, deleteById } from '~/lib/persistence';
import type { ServerChatSummary } from '~/lib/persistence/serverHistory';
import { archiveProject, listProjects, listThreads, type ProjectView } from '~/lib/persistence/serverProjects';
import { setRuntimeChoice } from '~/lib/runtime-adapter/choice';
import { currentProject } from '~/lib/stores/project';
import { useSession } from '~/lib/stores/session';

type Thread = ServerChatSummary & { authorId?: string; authorName?: string };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const hasRemoteThread = (threads: Thread[]) => threads.some((thread) => thread.metadata?.runtime === 'remote');

type RowProps = {
  project: ProjectView;
  myId: string | undefined;
  onOpenMembers?: (project: ProjectView) => void;
  onArchived: (id: string) => void;
};

function ProjectRow({ project, myId, onOpenMembers, onArchived }: RowProps) {
  const active = useStore(currentProject)?.id === project.id;
  const [manual, setManual] = useState<boolean | undefined>(undefined);
  const [threads, setThreads] = useState<Thread[] | undefined>(undefined);
  const [confirming, setConfirming] = useState<{ thread?: Thread } | undefined>(undefined);
  const loading = useRef(false);
  const open = manual ?? active;

  const load = useCallback(async (): Promise<Thread[]> => {
    loading.current = true;

    try {
      const loaded = (await listThreads(project.id)) as Thread[];
      setThreads(loaded);

      return loaded;
    } finally {
      loading.current = false;
    }
  }, [project.id]);

  useEffect(() => {
    if (open && threads === undefined && !loading.current) {
      load().catch((error) => toast.error(message(error)));
    }
  }, [open, threads, load]);

  const startThread = async () => {
    let known = threads;

    try {
      known ??= await load();
    } catch {
      known = [];
    }

    // A repository project's code exists only in its sandbox.
    await setRuntimeChoice(project.repoPath || hasRemoteThread(known) ? 'remote' : 'webcontainer');
    window.location.assign(`/?project=${encodeURIComponent(project.id)}`);
  };

  const archive = async () => {
    setConfirming(undefined);

    try {
      await archiveProject(project.id);
      onArchived(project.id);
    } catch (error) {
      toast.error(message(error));
    }
  };

  const removeThread = async (thread: Thread) => {
    setConfirming(undefined);

    if (!db) {
      return;
    }

    try {
      await deleteById(db, thread.id);
      setThreads((current) => current?.filter((item) => item.id !== thread.id));
    } catch (error) {
      toast.error(message(error));
    }
  };

  return (
    <li className="space-y-0.5 text-bolt-elements-textSecondary">
      <div className="flex items-center gap-1 px-2 py-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setManual(!open)}
          className="flex-1 min-w-0 flex items-center gap-2 text-left text-sm text-bolt-elements-textPrimary"
        >
          <span className={open ? 'i-ph:caret-down h-4 w-4' : 'i-ph:caret-right h-4 w-4'} aria-hidden="true" />
          <span className="truncate">{project.name}</span>
        </button>
        {project.lease && (
          <span className="text-xs text-bolt-elements-textTertiary truncate">
            {t('project.heldBy', { name: project.lease.name })}
          </span>
        )}
        {project.role !== 'viewer' && (
          <button type="button" aria-label={t('project.thread.new')} onClick={() => void startThread()}>
            <span className="i-ph:plus h-4 w-4" aria-hidden="true" />
          </button>
        )}
        {onOpenMembers && (
          <button type="button" aria-label={t('project.members')} onClick={() => onOpenMembers(project)}>
            <span className="i-ph:users h-4 w-4" aria-hidden="true" />
          </button>
        )}
        {project.role === 'owner' && (
          <button type="button" aria-label={t('project.archive')} onClick={() => setConfirming({})}>
            <span className="i-ph:archive h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>
      {open && (
        <ul className="pl-6 space-y-0.5">
          {(threads ?? []).map((thread) => {
            const mine = thread.authorId === myId;

            return (
              <li key={thread.id} className="flex items-center gap-1">
                <Link
                  to={`/chat/${mine ? thread.urlId : thread.id}`}
                  className="flex-1 min-w-0 truncate text-sm text-bolt-elements-textSecondary hover:text-bolt-elements-textPrimary"
                >
                  {thread.description || t('project.thread.untitled')}
                  {!mine && thread.authorName ? ` · ${thread.authorName}` : ''}
                </Link>
                {mine && (
                  <button
                    type="button"
                    aria-label={t('project.thread.delete')}
                    onClick={() => setConfirming({ thread })}
                  >
                    <span className="i-ph:trash h-4 w-4" aria-hidden="true" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <ConfirmationDialog
        isOpen={!!confirming}
        onClose={() => setConfirming(undefined)}
        onConfirm={() => void (confirming?.thread ? removeThread(confirming.thread) : archive())}
        title={confirming?.thread ? t('project.thread.delete') : t('project.archive')}
        description={
          confirming?.thread
            ? t('project.thread.delete.confirm', { name: confirming.thread.description ?? '' })
            : t('project.archive.confirm', { name: project.name })
        }
        confirmLabel={confirming?.thread ? t('project.thread.delete') : t('project.archive')}
        cancelLabel={t('project.cancel')}
        variant="destructive"
      />
    </li>
  );
}

export function ProjectList({
  query,
  onOpenMembers,
}: {
  query: string;
  onOpenMembers?: (project: ProjectView) => void;
}) {
  const { me } = useSession();
  const [projects, setProjects] = useState<ProjectView[] | undefined>(undefined);
  const openId = useStore(currentProject)?.id;

  // Again whenever another project is opened: one created on this page would otherwise be missing until a reload.
  useEffect(() => {
    listProjects()
      .then(setProjects)
      .catch((error) => toast.error(message(error)));
  }, [openId]);

  const needle = query.trim().toLowerCase();
  const shown = (projects ?? []).filter((project) => project.name.toLowerCase().includes(needle));

  return (
    <div className="px-1">
      {projects?.length === 0 && (
        <div className="px-4 text-gray-500 dark:text-gray-400 text-sm">{t('project.list.empty')}</div>
      )}
      <ul className="space-y-1">
        {shown.map((project) => (
          <ProjectRow
            key={project.id}
            project={project}
            myId={me?.userId}
            onOpenMembers={onOpenMembers}
            onArchived={(id) => setProjects((current) => current?.filter((item) => item.id !== id))}
          />
        ))}
      </ul>
    </div>
  );
}
