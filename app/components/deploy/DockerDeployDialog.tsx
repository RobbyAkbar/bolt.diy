import { useStore } from '@nanostores/react';
import { useCallback, useEffect, useState } from 'react';
import { Dialog, DialogDescription, DialogRoot, DialogTitle } from '~/components/ui/Dialog';
import { Select } from '~/components/ui/Select';
import { description } from '~/lib/persistence/useChatHistory';
import { runtime } from '~/lib/runtime-adapter';
import {
  DATABASE_LABELS,
  DeployFailedError,
  deployProject,
  getDeployConfig,
  listDeployments,
  removeDeployment,
  suggestAppName,
  type DatabaseEngine,
  type Deployment,
} from '~/lib/runtime-adapter/deploy';
import { classNames } from '~/utils/classNames';

interface Props {
  open: boolean;
  onClose: () => void;
}

type Status =
  | { kind: 'idle' }
  | { kind: 'deploying' }
  | { kind: 'done'; url: string }
  | { kind: 'failed'; message: string; logs?: string };

export function DockerDeployDialog({ open, onClose }: Props) {
  const projectDescription = useStore(description);
  const [name, setName] = useState('');
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const [apps, setApps] = useState<Deployment[]>([]);
  const [listError, setListError] = useState<string>();
  const [database, setDatabase] = useState<DatabaseEngine | ''>('');
  const [confirming, setConfirming] = useState<string>();

  // undefined while loading, null when the runtime could not tell us.
  const [appsDomain, setAppsDomain] = useState<string | null>();

  // Redeploying an existing app keeps its database; the engine cannot change without removing the app.
  const existingDatabase = apps.find((app) => app.name === name.trim())?.database;

  const refresh = useCallback(() => {
    listDeployments().then(
      (list) => {
        setApps(list);
        setListError(undefined);
      },
      (error: Error) => setListError(error.message),
    );
  }, []);

  useEffect(() => {
    if (open) {
      setName((current) => current || suggestAppName(projectDescription));
      setStatus({ kind: 'idle' });
      refresh();
      setAppsDomain(undefined);
      getDeployConfig().then(
        (config) => setAppsDomain(config.appsDomain),
        () => setAppsDomain(null),
      );
    }
  }, [open]);

  const deploy = async () => {
    setStatus({ kind: 'deploying' });

    try {
      const sandboxId = await (await runtime).remote?.sandboxId();

      if (!sandboxId) {
        throw new DeployFailedError('Switch this project to the Remote runtime to deploy it as a container.');
      }

      const result = await deployProject(sandboxId, name.trim(), existingDatabase ?? (database || undefined));
      setStatus({ kind: 'done', url: result.url });
      refresh();
    } catch (error) {
      setStatus({
        kind: 'failed',
        message: (error as Error).message,
        logs: error instanceof DeployFailedError ? error.logs : undefined,
      });
    }
  };

  const remove = async (app: string) => {
    // Removing deletes the app's data and database: the first click only asks.
    if (confirming !== app) {
      setConfirming(app);
      return;
    }

    setConfirming(undefined);

    try {
      await removeDeployment(app);
    } catch (error) {
      setListError((error as Error).message);
    }

    refresh();
  };

  const deploying = status.kind === 'deploying';

  return (
    <DialogRoot open={open} onOpenChange={(v) => !v && !deploying && onClose()}>
      <Dialog showCloseButton={!deploying} onClose={onClose}>
        <div className="p-6 flex flex-col gap-4 text-bolt-elements-textPrimary">
          <DialogTitle className="text-lg font-semibold">Deploy as container</DialogTitle>
          <DialogDescription className="text-sm text-bolt-elements-textSecondary">
            Builds this project into an image and runs it for signed-in RakIT users. Values in <code>.env</code> become
            environment variables of the container and are not baked into the image.
          </DialogDescription>

          <label className="flex flex-col gap-1 text-sm">
            App name
            <div className="flex items-center gap-1">
              <input
                aria-label="App name"
                className="flex-1 px-3 py-2 rounded-md bg-bolt-elements-background-depth-1 border border-bolt-elements-borderColor focus:outline-none focus:border-accent-500"
                value={name}
                disabled={deploying}
                onChange={(e) => setName(e.target.value.toLowerCase())}
              />
              {appsDomain !== null && <span className="text-bolt-elements-textTertiary">.{appsDomain ?? '…'}</span>}
            </div>
          </label>

          <div className="flex flex-col gap-1 text-sm">
            Database
            <Select<DatabaseEngine | ''>
              aria-label="Database"
              value={existingDatabase ?? database}
              disabled={deploying || Boolean(existingDatabase)}
              onValueChange={setDatabase}
              options={[
                { value: '', label: 'None' },
                ...(Object.entries(DATABASE_LABELS) as [DatabaseEngine, string][]).map(([value, label]) => ({
                  value,
                  label,
                })),
              ]}
            />
            <span className="text-xs text-bolt-elements-textTertiary">
              {existingDatabase
                ? `This app keeps its ${DATABASE_LABELS[existingDatabase]} database. Remove the app to change it.`
                : 'The app gets DATABASE_URL and DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME. Files written to DATA_DIR (/data) survive redeploys.'}
            </span>
          </div>

          <button
            className={classNames(
              'px-4 py-2 rounded-md text-sm text-white bg-accent-500 hover:bg-accent-600',
              'disabled:opacity-60 disabled:cursor-not-allowed',
            )}
            disabled={deploying || !name.trim()}
            onClick={deploy}
          >
            {deploying ? 'Building and starting… (this can take a few minutes)' : 'Deploy'}
          </button>

          {status.kind === 'done' && (
            <div className="text-sm" role="status">
              Live at{' '}
              <a className="text-accent-500 underline" href={status.url} target="_blank" rel="noreferrer">
                {status.url}
              </a>
            </div>
          )}

          {status.kind === 'failed' && (
            <div className="text-sm text-red-500 flex flex-col gap-2" role="alert">
              {status.message}
              {status.logs && (
                <pre className="max-h-48 overflow-auto text-xs p-2 rounded bg-bolt-elements-background-depth-3 text-bolt-elements-textSecondary whitespace-pre-wrap">
                  {status.logs}
                </pre>
              )}
            </div>
          )}

          <div className="flex flex-col gap-2 border-t border-bolt-elements-borderColor pt-3">
            <div className="text-sm font-medium">Your apps</div>
            {listError && <div className="text-xs text-red-500">{listError}</div>}
            {!listError && apps.length === 0 && (
              <div className="text-xs text-bolt-elements-textTertiary">Nothing deployed yet.</div>
            )}
            {apps.map((app) => (
              <div key={app.name} className="flex items-center gap-2 text-sm">
                <span
                  className={classNames('w-2 h-2 rounded-full', app.running ? 'bg-green-500' : 'bg-gray-400')}
                  title={app.running ? 'Running' : 'Stopped'}
                />
                <a
                  className="flex-1 truncate text-accent-500 underline"
                  href={app.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  {app.url}
                </a>
                {app.database && (
                  <span className="text-xs text-bolt-elements-textTertiary">{DATABASE_LABELS[app.database]}</span>
                )}
                <button
                  className="text-xs text-bolt-elements-textTertiary hover:text-red-500 disabled:opacity-60"
                  aria-label={`Remove ${app.name}`}
                  disabled={deploying}
                  title="Deletes the app, its files in /data and its database"
                  onClick={() => remove(app.name)}
                >
                  {confirming === app.name ? 'Click again to delete data' : 'Remove'}
                </button>
              </div>
            ))}
          </div>
        </div>
      </Dialog>
    </DialogRoot>
  );
}
