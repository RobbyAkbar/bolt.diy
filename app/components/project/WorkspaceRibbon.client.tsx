import { useStore } from '@nanostores/react';
import { useState } from 'react';
import { Button } from '~/components/ui/Button';
import { ConfirmationDialog } from '~/components/ui/Dialog';
import { t } from '~/lib/i18n';
import { currentProject, startEditing, takeOver } from '~/lib/stores/project';

/** Read-only notice for a project workspace someone else holds (or nobody does). Hidden while I hold it. */
export function WorkspaceRibbon() {
  const project = useStore(currentProject);
  const [confirming, setConfirming] = useState(false);

  if (!project || project.held) {
    return null;
  }

  const holder = project.lease?.name ?? '';
  const mayWrite = project.role !== 'viewer';
  const mayTakeOver = project.role === 'reviewer' || project.role === 'owner';

  let text = t('project.ribbon.viewer');

  if (mayWrite) {
    text = project.lease ? t('project.ribbon.heldBy', { name: holder }) : t('project.ribbon.free');
  }

  return (
    <div
      role="status"
      className="flex items-center gap-3 px-4 py-2 text-sm bg-amber-100 text-amber-900 dark:bg-amber-900/30 dark:text-amber-100"
    >
      <span>{text}</span>
      {mayWrite && !project.lease && (
        <Button size="sm" onClick={() => void startEditing()}>
          {t('project.startEditing')}
        </Button>
      )}
      {mayTakeOver && project.lease && (
        <Button size="sm" variant="outline" onClick={() => setConfirming(true)}>
          {t('project.takeover')}
        </Button>
      )}
      <ConfirmationDialog
        isOpen={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          void takeOver();
        }}
        title={t('project.takeover')}
        description={t('project.takeover.confirm', { name: holder })}
        confirmLabel={t('project.takeover')}
        cancelLabel={t('project.cancel')}
      />
    </div>
  );
}
