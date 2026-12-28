import { useEffect, useRef, useState } from 'react';
import { agentTaskRunner, chatTier, type Tier } from './client';
import type { ChatMode } from '~/lib/common/chat-mode';
import { sendBlock } from '~/lib/stores/project';

interface Options {
  chatMode: ChatMode;
  isLoading: boolean;
  tier: Tier | null;

  /** False while the composer holds anything that `send` would send along or clear. */
  composerEmpty: boolean;

  /** Switches the chat mode and the agent, as the mode buttons do. */
  setModes: (chatMode: ChatMode, agentMode: boolean) => void;
  send: (text: string) => void;
}

/** Lets code outside the chat hand a task to the agent for as long as the chat is mounted. */
export function useAgentTasks(options: Options) {
  const latest = useRef(options);
  latest.current = options;

  // A ref so a second call before the next render already sees the held task; the counter re-runs the effect.
  const held = useRef<string | null>(null);
  const [requests, setRequests] = useState(0);

  useEffect(() => {
    agentTaskRunner.set((text) => {
      if (latest.current.isLoading || held.current !== null) {
        return { sent: false, reason: 'busy' };
      }

      if (!latest.current.composerEmpty) {
        return { sent: false, reason: 'draft' };
      }

      const blockKey = sendBlock('build');

      if (blockKey) {
        return { sent: false, reason: 'blocked', blockKey };
      }

      held.current = text;
      latest.current.setModes('build', true);
      setRequests((n) => n + 1);

      return { sent: true };
    });

    return () => {
      agentTaskRunner.set(null);
      chatTier.set(null);
    };
  }, []);

  useEffect(() => {
    chatTier.set(options.tier);
  }, [options.tier]);

  const lastMode = useRef(options.chatMode);

  // Sends only after build mode has rendered, so the request body carries it, and never into a running stream.
  useEffect(() => {
    const leftBuild = lastMode.current === 'build' && options.chatMode !== 'build';
    lastMode.current = options.chatMode;

    // The user switched away before the task went out: drop it rather than send it on a later return.
    if (leftBuild) {
      held.current = null;
      return;
    }

    const text = held.current;

    if (text !== null && options.chatMode === 'build' && !options.isLoading) {
      held.current = null;
      latest.current.send(text);
    }
  }, [requests, options.chatMode, options.isLoading]);
}
