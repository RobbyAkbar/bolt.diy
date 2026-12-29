/**
 * How opening a thread treats the workspace. In a shared project the sandbox volume is the only source of truth for
 * the files: a thread is rebuilt from the snapshot and its messages only when the workspace is genuinely empty and this
 * browser holds the lease.
 */

import type { UIMessage } from 'ai';
import { getMessageAnnotations } from './messageMigration';
import { loadRepo } from '~/lib/repo/client';
import { runtime } from '~/lib/runtime-adapter';
import { enterProject } from '~/lib/stores/project';
import { loadTemplateView } from '~/lib/templates/client';

export type ThreadPlan = { materialize: boolean; restore: boolean; replay: boolean };

export type ThreadWorkspace = {
  runtimeKind: 'webcontainer' | 'remote';
  fresh: boolean;
  held: boolean;

  /** The sandbox could not say whether it is fresh: `fresh` reads false, and its contents are not to be uploaded. */
  unsure?: true;
};

export function planThreadOpen(i: {
  runtimeKind: 'webcontainer' | 'remote';
  fresh: boolean;
  held: boolean;

  /** undefined = the project has no snapshot yet. */
  snapshotChatIndex: string | undefined;
  messageIds: string[];
}): ThreadPlan {
  // A WebContainer is empty on every page load and belongs to this browser alone.
  const materialize = i.runtimeKind === 'webcontainer' || (i.fresh && i.held);

  return {
    materialize,
    restore: materialize && i.snapshotChatIndex !== undefined,
    replay: materialize && (i.snapshotChatIndex === undefined || i.messageIds.includes(i.snapshotChatIndex)),
  };
}

/** enterProject, then ask the runtime whether the volume is new. A sandbox that cannot be opened counts as not fresh (in doubt, write nothing). */
export async function openThreadWorkspace(chat: { projectId?: string; authorId?: string }): Promise<ThreadWorkspace> {
  const project = chat.projectId ? await enterProject(chat.projectId, chat.authorId) : undefined;
  const container = await runtime;
  const fresh = await container.remote?.fresh().catch(() => undefined);

  /*
   * Now that the sandbox is open, its Git state can be read (a look taken earlier found no workspace). For a
   * repository project held here without its code, loading the view starts the clone (once per page load).
   */
  if (project?.repoPath) {
    void loadRepo();
  }

  if (project?.templateId) {
    void loadTemplateView();
  }

  const workspace: ThreadWorkspace = {
    runtimeKind: container.kind,
    fresh: fresh ?? false,
    held: project?.held ?? false,
  };

  return container.remote && fresh === undefined ? { ...workspace, unsure: true } : workspace;
}

/** The last chatSummary annotation in the thread. */
export function threadSummary(messages: UIMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const annotation = getMessageAnnotations(messages[index]).find((entry) => entry.type === 'chatSummary');

    if (annotation) {
      return annotation.summary as string;
    }
  }

  return undefined;
}

/** Tells the runtime the volume now holds the project, so the next open does not report it fresh. Never throws. */
export async function settleWorkspace(): Promise<void> {
  try {
    await (await runtime).remote?.settle();
  } catch {
    // Only an optimisation: a missed settle means the next open reports the volume fresh again.
  }
}
