import { useStore } from '@nanostores/react';
import { useEffect } from 'react';
import { toast } from 'react-toastify';
import { IconButton } from '~/components/ui/IconButton';
import { t } from '~/lib/i18n';
import {
  checkRemoteRuntime,
  remoteRuntimeAvailable,
  remoteRuntimeMissing,
  runtimeBlocked,
  runtimeKind,
  setRuntimeChoice,
} from '~/lib/runtime-adapter/choice';
import { currentProject } from '~/lib/stores/project';
import { useSession } from '~/lib/stores/session';

/** Switches the current project (or the next new chat) between WebContainer and the Remote Linux runtime. */
export function RuntimeToggle() {
  const available = useStore(remoteRuntimeAvailable);
  const kind = useStore(runtimeKind);
  const missing = useStore(remoteRuntimeMissing);
  const blocked = useStore(runtimeBlocked);
  const { me } = useSession();
  const repoProject = !!useStore(currentProject)?.repoPath;

  useEffect(() => {
    void checkRemoteRuntime();
  }, []);

  if (blocked) {
    return (
      <IconButton
        title={t('runtime.unreachable')}
        className="transition-all flex items-center gap-1 bg-bolt-elements-item-backgroundDefault text-bolt-elements-icon-error"
        onClick={() => window.location.reload()}
      >
        <div className="i-ph:cloud-slash text-lg" />
        <span className="text-xs">{t('runtime.unreachable')}</span>
      </IconButton>
    );
  }

  // Remote-only: there is nothing to switch.
  if (me?.runtimeMode === 'remote-only') {
    return null;
  }

  if (missing) {
    // Never switch a Remote project silently: say it is running in the browser until the service is back.
    return (
      <IconButton
        title="This is a Remote project, but the Remote runtime is unreachable from here. It is running in WebContainer for now; reload when the service is back."
        className="transition-all flex items-center gap-1 bg-bolt-elements-item-backgroundDefault text-bolt-elements-icon-error"
        onClick={() => window.location.reload()}
      >
        <div className="i-ph:cloud-slash text-lg" />
        <span className="text-xs">Remote unavailable</span>
      </IconButton>
    );
  }

  if (!available && kind !== 'remote') {
    return null;
  }

  const remote = kind === 'remote';

  // A repository project's code exists only in its sandbox: there is no WebContainer to switch to.
  if (remote && repoProject) {
    return null;
  }

  const switchRuntime = async () => {
    const chatUrlId = /^\/chat\/([^/]+)/.exec(window.location.pathname)?.[1];

    try {
      await setRuntimeChoice(remote ? 'webcontainer' : 'remote', {
        chatUrlId: chatUrlId && decodeURIComponent(chatUrlId),
      });

      // Runtimes are chosen at page load; files are restored into the new one from chat history.
      window.location.reload();
    } catch (error) {
      toast.error(`Could not switch runtime: ${(error as Error).message}`);
    }
  };

  return (
    <IconButton
      title={
        remote
          ? 'Remote runtime: a real Linux sandbox (any language, databases, pip, apt). Click to use WebContainer.'
          : 'WebContainer: runs in your browser (JavaScript only). Click to use the Remote runtime.'
      }
      className="transition-all flex items-center gap-1 bg-bolt-elements-item-backgroundDefault text-bolt-elements-item-contentDefault"
      onClick={switchRuntime}
    >
      <div className={remote ? 'i-ph:cloud text-lg' : 'i-ph:browser text-lg'} />
      <span className="text-xs">{remote ? 'Remote' : 'WebContainer'}</span>
    </IconButton>
  );
}
