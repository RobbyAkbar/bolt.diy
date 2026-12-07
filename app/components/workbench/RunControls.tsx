import { useStore } from '@nanostores/react';
import { useEffect, useRef } from 'react';
import { toast } from 'react-toastify';
import { Button } from '~/components/ui/Button';
import type { RunProcessState, RunStatus } from '~/lib/run/types';
import { runtimeKind } from '~/lib/runtime-adapter/choice';
import { workbenchStore } from '~/lib/stores/workbench';
import { classNames } from '~/utils/classNames';

export const SETUP_RUN_PROMPT =
  'Inspect this project and write .rakit/run.json so every part of it runs (databases, APIs, frontends), then start it with project_run and check its status.';

const DOT_COLOR: Record<RunProcessState, string> = {
  running: 'bg-green-500',
  starting: 'bg-yellow-500',
  stopped: 'bg-gray-400',
  failed: 'bg-red-500',
  exited: 'bg-red-500',
  blocked: 'bg-red-500',
};

/** Reacts to a finished job: preview on success, one alert on failure. */
function finish(status: RunStatus) {
  const bad = status.processes.find((p) => p.state === 'failed' || p.state === 'blocked');

  if (bad || status.setup?.state === 'failed') {
    const tail = bad ? bad.logTail : status.setup?.logTail;

    workbenchStore.actionAlert.set({
      type: 'error',
      title: `Run failed: ${bad?.name ?? 'setup'}`,
      description:
        (bad ? (bad.error ?? (bad.exitCode !== undefined ? `exit code ${bad.exitCode}` : '')) : '') ||
        status.setup?.error ||
        '',
      content: (tail ?? []).join('\n'),
    });
  } else if (
    status.processes.length > 0 &&
    status.processes.every((p) => p.state === 'running') &&
    status.processes.some((p) => p.port !== undefined)
  ) {
    workbenchStore.currentView.set('preview');
  }
}

export function RunControls({ sendMessage }: { sendMessage: (text: string) => void }) {
  const kind = useStore(runtimeKind);
  const status = useStore(workbenchStore.run.status);
  const busy = useStore(workbenchStore.run.busy);

  // Job id present at click time (no clock: sandbox and browser clocks differ) until a different job appears, then that job's id until it finishes.
  const armed = useRef<{ baseline?: string } | undefined>(undefined);
  const watching = useRef<string | undefined>(undefined);

  useEffect(() => {
    const job = status?.job;

    if (!status || !job) {
      return;
    }

    if (armed.current && job.id !== armed.current.baseline) {
      watching.current = job.id;
      armed.current = undefined;
    }

    if (watching.current === job.id && job.state === 'done') {
      watching.current = undefined;
      finish(status);
    }
  }, [status]);

  if (kind !== 'remote' || !status) {
    return null;
  }

  const start = (action: 'up' | 'down' | 'restart') => {
    watching.current = undefined;
    armed.current = action === 'down' ? undefined : { baseline: workbenchStore.run.status.get()?.job?.id };

    workbenchStore.run.run(action).then(
      (reply) => {
        if (reply?.busy) {
          // it followed someone else's job: that job's outcome is not this click's
          armed.current = undefined;
          watching.current = undefined;
          toast.info('Another run job is in progress');
        }
      },
      (error: unknown) => {
        armed.current = undefined;
        toast.error(error instanceof Error ? error.message : String(error));
      },
    );
  };

  const active = status.processes.some((p) => p.state === 'running' || p.state === 'starting');
  const invalid = status.config === 'invalid';
  const configOk = status.config === 'ok';

  return (
    <div className="flex items-center gap-1.5 mr-1">
      {status.processes.map((p) => (
        <button
          key={p.name}
          aria-label={`${p.name}: ${p.state}`}
          title={`${p.name}: ${p.state}`}
          className={classNames('w-2.5 h-2.5 rounded-full', DOT_COLOR[p.state])}
          onClick={() => {
            workbenchStore.run.logTarget.set(p.name);
            workbenchStore.toggleTerminal(true);
          }}
        />
      ))}
      {busy && <span className="i-svg-spinners:90-ring-with-bg text-sm text-bolt-elements-textSecondary" />}
      {busy && status.setup?.state === 'running' && status.setup.step && (
        <span className="text-xs text-bolt-elements-textSecondary">{status.setup.step}</span>
      )}
      {invalid && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            workbenchStore.setSelectedFile('/home/project/.rakit/run.json');
            workbenchStore.currentView.set('code');
          }}
        >
          Open run.json
        </Button>
      )}
      {!active ? (
        <Button
          size="sm"
          disabled={busy || invalid}
          title={invalid ? status.error : undefined}
          onClick={() => (status.config === 'missing' ? sendMessage(SETUP_RUN_PROMPT) : start('up'))}
        >
          <span className="i-ph:play mr-1" />
          Run
        </Button>
      ) : (
        <>
          {configOk && (
            <Button size="sm" disabled={busy} onClick={() => start('restart')}>
              <span className="i-ph:arrow-clockwise mr-1" />
              Restart
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={busy} onClick={() => start('down')}>
            <span className="i-ph:stop mr-1" />
            Stop
          </Button>
        </>
      )}
    </div>
  );
}
