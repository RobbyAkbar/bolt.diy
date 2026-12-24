import { useStore } from '@nanostores/react';
import { useEffect, useState } from 'react';
import { toast } from 'react-toastify';
import { RepoSection } from './RepoSection';
import { ConfirmationDialog } from '~/components/ui/Dialog';
import { t } from '~/lib/i18n';
import { runtimeKind } from '~/lib/runtime-adapter/choice';
import { loadSavePoints, restoreSavePoint, savePoint, savePoints, type SavePoint } from '~/lib/savepoints/client';
import { currentProject } from '~/lib/stores/project';
import { workbenchStore } from '~/lib/stores/workbench';
import { classNames } from '~/utils/classNames';

/** The tab beside the Code/Diff/Preview slider. */
export function HistoryTabButton({ selected }: { selected: boolean }) {
  return (
    <button
      type="button"
      className={classNames(
        'rounded-full px-2.5 py-0.5 text-sm',
        selected
          ? 'bg-bolt-elements-item-backgroundAccent text-bolt-elements-item-contentAccent'
          : 'text-bolt-elements-item-contentDefault hover:text-bolt-elements-item-contentActive',
      )}
      onClick={() => workbenchStore.selectWorkbenchView('history', { userInitiated: true })}
    >
      {t('history.tab')}
    </button>
  );
}

const BUTTON =
  'rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-2 py-1 text-sm text-bolt-elements-textPrimary hover:bg-bolt-elements-background-depth-3 disabled:opacity-50';

export function HistoryPanel() {
  const points = useStore(savePoints);
  const kind = useStore(runtimeKind);
  const project = useStore(currentProject);
  const projectId = project?.id;
  const held = project?.held === true;
  const selected = useStore(workbenchStore.currentView) === 'history';

  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [down, setDown] = useState(false); // the workspace is not running
  const [restoring, setRestoring] = useState<SavePoint>();

  const available = kind === 'remote' && !!projectId && !down;

  // Reload when the open project changes, so one project's history never shows under another.
  useEffect(() => {
    savePoints.set(null);
  }, [projectId, kind]);

  // Also on every visit to the tab, which retries a workspace that was not running.
  useEffect(() => {
    if (selected) {
      setDown(false);
      loadSavePoints().catch((error) => fail(error, setDown));
    }
  }, [selected, projectId, kind]);

  /** Resolves true when the request itself succeeded, whether or not anything changed. */
  const run = async (action: () => Promise<boolean>, done: string): Promise<boolean> => {
    setBusy(true);

    try {
      // Unsaved editor buffers go to the sandbox first; the confirmation promises they are kept.
      await workbenchStore.saveAllFiles();

      if (await action()) {
        toast.success(t(done));
      } else {
        toast.info(t('history.nothing'));
      }

      return true;
    } catch (error) {
      fail(error, setDown);

      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!available) {
    return <p className="p-4 text-sm text-bolt-elements-textSecondary">{t('history.unavailable')}</p>;
  }

  return (
    <div className="h-full overflow-auto p-4 text-sm text-bolt-elements-textPrimary">
      <RepoSection />
      {held ? (
        <form
          className="mb-4 flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void run(() => savePoint(note.trim() || undefined), 'history.saved').then((ok) => ok && setNote(''));
          }}
        >
          <input
            className="min-w-0 flex-1 rounded border border-bolt-elements-borderColor bg-bolt-elements-background-depth-2 px-2 py-1 text-bolt-elements-textPrimary"
            aria-label={t('history.save.placeholder')}
            value={note}
            maxLength={200}
            placeholder={t('history.save.placeholder')}
            onChange={(event) => setNote(event.target.value)}
          />
          <button type="submit" className={BUTTON} disabled={busy}>
            {t('history.save')}
          </button>
        </form>
      ) : (
        <p className="mb-4 text-bolt-elements-textSecondary">{t('history.readonly')}</p>
      )}
      {points?.length === 0 && <p className="text-bolt-elements-textSecondary">{t('history.empty')}</p>}
      <ul>
        {points?.map((point) => (
          <li key={point.sha} className="flex items-center gap-2 border-b border-bolt-elements-borderColor py-2">
            <div className="min-w-0 flex-1">
              <div className="truncate">{point.subject}</div>
              <div className="text-xs text-bolt-elements-textSecondary">
                {point.authorName} · {new Date(point.at).toLocaleString()}
              </div>
            </div>
            {held && (
              <button className={BUTTON} disabled={busy} onClick={() => setRestoring(point)}>
                {t('history.restore')}
              </button>
            )}
          </li>
        ))}
      </ul>
      <ConfirmationDialog
        isOpen={!!restoring}
        onClose={() => setRestoring(undefined)}
        onConfirm={() => {
          const sha = restoring!.sha;
          setRestoring(undefined);
          void run(() => restoreSavePoint(sha), 'history.restored').then((ok) => {
            // The file watcher can miss files in re-created folders.
            if (ok) {
              workbenchStore.loadTree().catch(() => undefined);
            }
          });
        }}
        title={t('history.restore')}
        description={t('history.restore.confirm', { name: restoring?.subject ?? '' })}
        confirmLabel={t('history.restore')}
        cancelLabel={t('project.cancel')}
      />
    </div>
  );
}

function fail(error: unknown, setDown: (down: boolean) => void) {
  const { message, status, code } = error as { message?: string; status?: number; code?: string };

  if (status === 409 && code === 'merging') {
    toast.error(t('repo.merging.save'));

    return;
  }

  if (status === 409 && code === 'not-cloned') {
    toast.error(t('repo.error.not-cloned'));

    return;
  }

  if (status === 409 && message === 'Workspace is not running') {
    setDown(true);

    return;
  }

  toast.error(t('history.failed', { error: message ?? String(error) }));
}
