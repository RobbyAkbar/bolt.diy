import { useEffect, useRef, useState, type RefObject } from 'react';
import { toast } from 'react-toastify';
import type { ChatMode } from '~/lib/common/chat-mode';
import { t } from '~/lib/i18n';
import { agreeRequirements, requirementsCardActions } from '~/lib/requirements/client';

interface Options {
  chatMode: ChatMode;
  isLoading: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;

  /** Switches the chat to build mode with the agent on. */
  startBuild: () => void;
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
              toast.error(t('chat.requirements.invalid'));
              return false;
            }

            latest.current.startBuild();
            setBuildRequested(true);

            return true;
          })
          .catch((error) => {
            toast.error(error instanceof Error ? error.message : String(error));
            return false;
          }),
      revise: () => latest.current.textareaRef.current?.focus(),
    });

    return () => requirementsCardActions.set(null);
  }, []);

  // Sends only after build mode has rendered, so the request body carries it, and never into a running stream.
  useEffect(() => {
    if (buildRequested && options.chatMode === 'build' && !options.isLoading) {
      setBuildRequested(false);
      latest.current.send(t('chat.requirements.buildMessage'));
    }
  }, [buildRequested, options.chatMode, options.isLoading]);
}
