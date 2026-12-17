import { useEffect, useRef, useState, type RefObject } from 'react';
import { toast } from 'react-toastify';
import type { ChatMode } from '~/lib/common/chat-mode';
import { t } from '~/lib/i18n';
import { agreeRequirements, requirementsCardActions } from '~/lib/requirements/client';
import { sendBlock } from '~/lib/stores/project';

interface Options {
  chatMode: ChatMode;
  isLoading: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;

  /** Switches the chat mode and the agent, as the mode buttons do. */
  setModes: (chatMode: ChatMode, agentMode: boolean) => void;
  send: (text: string) => void;
}

/** Registers the summary card's actions for as long as the chat is mounted. */
export function useRequirementsCard(options: Options) {
  const latest = useRef(options);
  latest.current = options;

  const [buildRequested, setBuildRequested] = useState(false);

  useEffect(() => {
    requirementsCardActions.set({
      // Resolves false on a failure, so the card can offer Build again.
      build: () =>
        agreeRequirements()
          .then((agreed) => {
            if (!agreed) {
              toast.error(t(sendBlock('build') ?? 'chat.requirements.invalid'));
              return false;
            }

            latest.current.setModes('build', true);
            setBuildRequested(true);

            return true;
          })
          .catch((error) => {
            toast.error(error instanceof Error ? error.message : String(error));
            return false;
          }),
      revise: () => {
        latest.current.setModes('interview', false);
        latest.current.textareaRef.current?.focus();
      },
    });

    return () => requirementsCardActions.set(null);
  }, []);

  const lastMode = useRef(options.chatMode);

  // Sends only after build mode has rendered, so the request body carries it, and never into a running stream.
  useEffect(() => {
    const leftBuild = lastMode.current === 'build' && options.chatMode !== 'build';
    lastMode.current = options.chatMode;

    // The user switched away before the build message went out: drop it rather than send it on a later return.
    if (leftBuild) {
      setBuildRequested(false);
      return;
    }

    if (buildRequested && options.chatMode === 'build' && !options.isLoading) {
      setBuildRequested(false);
      latest.current.send(t('chat.requirements.buildMessage'));
    }
  }, [buildRequested, options.chatMode, options.isLoading]);
}
