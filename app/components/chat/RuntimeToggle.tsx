import { useStore } from '@nanostores/react';
import { useEffect } from 'react';
import { toast } from 'react-toastify';
import { IconButton } from '~/components/ui/IconButton';
import {
  checkRemoteRuntime,
  remoteRuntimeAvailable,
  runtimeKind,
  setRuntimeChoice,
} from '~/lib/runtime-adapter/choice';

/** Switches the current project (or the next new chat) between WebContainer and the Remote Linux runtime. */
export function RuntimeToggle() {
  const available = useStore(remoteRuntimeAvailable);
  const kind = useStore(runtimeKind);

  useEffect(() => {
    void checkRemoteRuntime();
  }, []);

  if (!available && kind !== 'remote') {
    return null;
  }

  const remote = kind === 'remote';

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
