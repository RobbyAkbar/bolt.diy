import { useStore } from '@nanostores/react';
import { generateId, type UIMessage } from 'ai';
import { atom } from 'nanostores';
import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { useLoaderData, useNavigate, useParams, useSearchParams, type NavigateFunction } from 'react-router';
import { toast } from 'react-toastify';
import { startAutoSnapshot } from './autoSnapshot';
import { getCachedMessages, getCachedSnapshot, invalidateChatCache } from './chatCache';
import { createChatSaveQueue } from './chatSaveQueue';
import {
  getMessagesByIdRaw,
  getMessagesByUrlIdRaw,
  openDatabase,
  setMessages,
  duplicateChat,
  createChatFromMessages,
  createChatWithNextId,
  setSnapshot,
  getGitArchive,
  isServerHistory,
  setGitArchive,
  type IChatMetadata,
} from './db';
import { createMessage, getMessageAnnotations, getMessageText, hasMessageFlag, type AnyPart } from './messageMigration';
import { migrateBrowserHistory } from './migrateToServer';
import { captureGitArchive, fillBinaryContents, gitStateHash, restoreGitArchive } from './projectArchive';
import {
  openThreadWorkspace,
  planThreadOpen,
  settleWorkspace,
  threadSummary,
  type ThreadPlan,
  type ThreadWorkspace,
} from './projectWorkspace';
import { listThreads } from './serverProjects';
import type { Snapshot } from './types';
import { t } from '~/lib/i18n';
import { runtime } from '~/lib/runtime-adapter';
import { needsFreshPage, page, runtimeKind, withActiveRuntime } from '~/lib/runtime-adapter/choice';
import type { FileMap } from '~/lib/stores/files';
import { logStore } from '~/lib/stores/logs'; // Import logStore
import { currentProject, holdsLease, leaveProject } from '~/lib/stores/project';
import { workbenchStore } from '~/lib/stores/workbench';
import type { ContextAnnotation } from '~/types/context';
import { WORK_DIR } from '~/utils/constants';
import { detectProjectCommands, type ProjectCommands } from '~/utils/projectCommands';

export interface ChatHistoryItem {
  id: string;
  urlId?: string;
  description?: string;
  messages: UIMessage[];
  timestamp: string;
  metadata?: IChatMetadata;
  projectId?: string;
  authorId?: string;
}

const persistenceEnabled = !import.meta.env.VITE_DISABLE_PERSISTENCE;

export const db = persistenceEnabled ? await openDatabase() : undefined;

// Module scope = once per page load; background, never blocks chat loading.
if (typeof window !== 'undefined' && db && isServerHistory(db)) {
  void migrateBrowserHistory(db);
}

export const chatId = atom<string | undefined>(undefined);
export const description = atom<string | undefined>(undefined);
export const chatMetadata = atom<IChatMetadata | undefined>(undefined);

/*
 * Route id of a chat just imported from a repository cloned into the workdir. Its first load keeps the
 * workdir instead of emptying it, so the clone's .git (which no message carries) survives.
 */
let workdirHandoff: string | undefined;

// Per chat record id: the .git state last uploaded, and which over-cap warnings were already shown.
const uploadedGitHash = new Map<string, string>();

// Hash of the last snapshot payload uploaded per chat record, so unchanged autosaves skip the upload.
const uploadedSnapshotHash = new Map<string, string>();

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const warnedOverCap = new Set<string>();

function warnOnce(key: string, message: string) {
  if (!warnedOverCap.has(key)) {
    warnedOverCap.add(key);
    toast.warning(message);
  }
}

let filesystemTransitionQueue: Promise<void> = Promise.resolve();

function serializeFilesystemTransition<T>(operation: () => Promise<T>): Promise<T> {
  const transition = filesystemTransitionQueue.then(operation, operation);
  filesystemTransitionQueue = transition.then(
    () => undefined,
    () => undefined,
  );

  return transition;
}

/*
 * A shared project's snapshot is downloaded only when the workspace is going to be written, and read past the
 * per-chat cache: it belongs to the project, and another thread may have replaced it since it was cached.
 */
async function planSharedWorkspace(
  database: NonNullable<typeof db>,
  workspace: ThreadWorkspace,
  messageIds: string[],
  snapshotChatId: () => Promise<string | undefined> | string,
): Promise<{ plan: ThreadPlan; snapshot?: Snapshot; snapshotChatId?: string }> {
  if (!planThreadOpen({ ...workspace, snapshotChatIndex: undefined, messageIds }).materialize) {
    return { plan: { materialize: false, restore: false, replay: false } };
  }

  const id = await snapshotChatId();

  let snapshot: Snapshot | undefined;

  if (id) {
    invalidateChatCache(id);
    snapshot = await getCachedSnapshot(database, id);
  }

  return {
    plan: planThreadOpen({ ...workspace, snapshotChatIndex: snapshot?.chatIndex, messageIds }),
    snapshot,
    snapshotChatId: id,
  };
}

/** Stand-ins for a thread whose messages stay archived because its files are already in the workspace. */
/** The Remote adapter keeps the first sandbox it opened for the life of the page: another project needs a fresh page. */
function enteredOtherProject(projectId: string | undefined): boolean {
  const entered = currentProject.get()?.id;

  return entered !== undefined && entered !== projectId;
}

function threadOpenedMessages(messageId: string, summary: string | undefined): UIMessage[] {
  const text = t('project.thread.opened');

  return [
    createMessage({
      id: generateId(),
      role: 'user',
      text: `Restore project from snapshot`,
      flags: ['no-store', 'hidden'],
    }) as UIMessage,
    {
      ...(createMessage({ id: messageId, role: 'assistant', text, flags: ['no-store'] }) as UIMessage),
      parts: [
        { type: 'text', text },
        ...(summary ? [{ type: 'data-chatSummary', data: { chatId: messageId, summary } }] : []),
      ] as unknown as UIMessage['parts'],
      annotations: ['no-store', ...(summary ? [{ chatId: messageId, type: 'chatSummary', summary }] : [])],
    } as unknown as UIMessage,
  ];
}

export function useChatHistory({ loadHistory = true }: { loadHistory?: boolean } = {}) {
  const navigate = useNavigate();
  const { id: paramId } = useParams<{ id?: string }>();
  const loaderData = useLoaderData<{ id?: string }>() as { id?: string } | undefined;
  const mixedId = paramId ?? loaderData?.id;
  const [searchParams] = useSearchParams();

  const [archivedMessages, setArchivedMessages] = useState<UIMessage[]>([]);
  const [initialMessages, setInitialMessages] = useState<UIMessage[]>([]);
  const [restoredProject, setRestoredProject] = useState<ProjectCommands>();
  const [ready, setReady] = useState<boolean>(false);
  const [urlId, setUrlId] = useState<string | undefined>();

  /*
   * Whether `initialMessages` belong to a different chat than the one that was
   * on screen. Consumers that keep their own per-chat state, such as the message
   * parser, need it to tell a switch apart from a re-read of the same chat.
   */
  const [chatChanged, setChatChanged] = useState(false);

  /*
   * The chat the messages, artifacts and files on screen belong to. Keyed on the
   * persisted record rather than on the route, because storeMessageHistory moves
   * a chat that is already on screen to /chat/<id> with history.replaceState,
   * which the router does pick up. That re-run is not a switch.
   */
  const loadedChatIdRef = useRef<string | undefined>(undefined);
  const loadGenerationRef = useRef(0);
  const routeHandoffChatIdRef = useRef<string | undefined>(undefined);
  const pendingChatCreationRef = useRef<Promise<{ id: string; urlId?: string }> | undefined>(undefined);
  const pendingChatNavigationRef = useRef<{ id: string; urlId?: string } | undefined>(undefined);
  const [messageHistoryQueue] = useState(createChatSaveQueue);
  const messageHistoryGenerationRef = useRef(0);
  const persistenceRouteRef = useRef(mixedId);
  const persistenceMountedRef = useRef(false);

  // Last stored message and summary of the open chat, for autosaves made outside an AI response.
  const lastStoredRef = useRef<{ chatId: string; messageId: string; summary?: string } | undefined>(undefined);

  /*
   * Whether the file map mirrors the whole workspace (restored, replayed or listed from disk). A shared project's
   * snapshot is only uploaded while it does: a partial map would replace the project's files with that part.
   */
  const workspaceKnownRef = useRef(true);
  const openChatId = useStore(chatId);

  useLayoutEffect(() => {
    persistenceMountedRef.current = true;

    return () => {
      persistenceMountedRef.current = false;
      messageHistoryGenerationRef.current++;
      messageHistoryQueue.discardCheckpoint();
    };
  }, [messageHistoryQueue]);

  useLayoutEffect(() => {
    if (persistenceRouteRef.current !== mixedId) {
      persistenceRouteRef.current = mixedId;
      messageHistoryGenerationRef.current++;
      messageHistoryQueue.discardCheckpoint();
    }
  }, [mixedId, messageHistoryQueue]);

  useEffect(() => {
    let cleanup: () => void = () => undefined;

    /*
     * Export/duplicate consumers do not own the chat or its filesystem.
     * Only Chat loads history and manages workbench transitions.
     */
    if (!loadHistory) {
      setReady(true);

      return cleanup;
    }

    const generation = ++loadGenerationRef.current;
    const isCurrentLoad = () => loadGenerationRef.current === generation;

    cleanup = () => {
      if (isCurrentLoad()) {
        loadGenerationRef.current++;
      }
    };

    if (!db) {
      setReady(true);

      if (persistenceEnabled) {
        const error = new Error('Chat persistence is unavailable');
        logStore.logError('Chat persistence initialization failed', error);
        toast.error('Chat persistence is unavailable');
      }

      return cleanup;
    }

    const shared = db && isServerHistory(db);

    if (mixedId) {
      if (!routeHandoffChatIdRef.current) {
        setReady(false);
      }

      getCachedMessages(db, mixedId)
        .then(async (storedMessages) => {
          const snapshot =
            storedMessages && !(shared && storedMessages.projectId)
              ? await getCachedSnapshot(db, storedMessages.id)
              : undefined;

          return [storedMessages, snapshot] as const;
        })
        .then(async ([storedMessages, cachedSnapshot]) => {
          if (!isCurrentLoad()) {
            return;
          }

          if (storedMessages && storedMessages.messages.length > 0) {
            if (routeHandoffChatIdRef.current === storedMessages.id && loadedChatIdRef.current === storedMessages.id) {
              /*
               * A new chat has just been persisted and its route is catching
               * up. Keep ChatImpl mounted and retain its completed live state.
               */
              routeHandoffChatIdRef.current = undefined;
              setChatChanged(false);
              setReady(true);

              return;
            }

            /*
             * Keyed on the persisted record, not on the route. The effect also
             * re-runs for a rewind or a `?prompt=` navigation within the same
             * chat, and those must not empty the project.
             */
            const switchedChat = loadedChatIdRef.current !== storedMessages.id;

            if (
              switchedChat &&
              needsFreshPage(storedMessages.metadata?.runtime, {
                leavingProject: loadedChatIdRef.current !== undefined || enteredOtherProject(storedMessages.projectId),
              })
            ) {
              page.reload();
              return;
            }

            // Before any files are restored: the Remote runtime finds this project's sandbox through its metadata.
            chatMetadata.set(storedMessages.metadata);

            let snapshot = cachedSnapshot;
            let plan: ThreadPlan | undefined;
            let workspace: ThreadWorkspace | undefined;

            // Per thread open: a project's workspace is unknown until restored, replayed or listed below.
            if (switchedChat) {
              workspaceKnownRef.current = !(shared && storedMessages.projectId);
            }

            if (shared && storedMessages.projectId) {
              workspace = await openThreadWorkspace(storedMessages);

              if (!isCurrentLoad()) {
                return;
              }

              ({ plan, snapshot } = await planSharedWorkspace(
                db,
                workspace,
                storedMessages.messages.map((message) => message.id),
                () => storedMessages.id,
              ));

              if (!isCurrentLoad()) {
                return;
              }
            }

            /*
             * Emptied before anything of the incoming chat is written, so the
             * messages, the artifacts and the container never describe different
             * chats.
             */
            const keepWorkdir =
              loadedChatIdRef.current === undefined &&
              workdirHandoff !== undefined &&
              (workdirHandoff === storedMessages.urlId || workdirHandoff === storedMessages.id);

            if (switchedChat) {
              workdirHandoff = undefined;
            }

            if (switchedChat && !keepWorkdir && (plan?.materialize ?? true)) {
              await serializeFilesystemTransition(async () => {
                if (isCurrentLoad()) {
                  await workbenchStore.resetWorkbench(isCurrentLoad);
                }
              });

              if (!isCurrentLoad()) {
                return;
              }
            }

            /*
             * const snapshotStr = localStorage.getItem(`snapshot:${mixedId}`); // Remove localStorage usage
             * const snapshot: Snapshot = snapshotStr ? JSON.parse(snapshotStr) : { chatIndex: 0, files: {} }; // Use snapshot from DB
             */
            const validSnapshot: Snapshot = snapshot || { chatIndex: '', files: {} }; // Ensure snapshot is not undefined
            const summary = validSnapshot.summary;

            const rewindId = plan ? null : searchParams.get('rewindTo');

            let startingIdx = -1;

            const endingIdx = rewindId
              ? storedMessages.messages.findIndex((m) => m.id === rewindId) + 1
              : storedMessages.messages.length;

            const snapshotIndex = storedMessages.messages.findIndex((m) => m.id === validSnapshot.chatIndex);

            if (snapshotIndex >= 0 && snapshotIndex < endingIdx) {
              startingIdx = snapshotIndex;
            }

            if (snapshotIndex > 0 && storedMessages.messages[snapshotIndex].id == rewindId) {
              startingIdx = -1;
            }

            let filteredMessages = storedMessages.messages.slice(startingIdx + 1, endingIdx);
            let archivedMessages: UIMessage[] = [];
            let restoredProject: ProjectCommands | undefined;

            if (startingIdx >= 0) {
              archivedMessages = storedMessages.messages.slice(0, startingIdx + 1);
            }

            if (startingIdx >= 0 && (switchedChat || rewindId)) {
              await restoreSnapshot(validSnapshot, isCurrentLoad, storedMessages.id);

              if (!isCurrentLoad()) {
                return;
              }
            }

            if (startingIdx >= 0 && validSnapshot.preserveMessagesOnRestore) {
              archivedMessages = [];
              filteredMessages = storedMessages.messages.slice(0, endingIdx);
            } else if (startingIdx >= 0) {
              const restoredAssistantText = 'RakIT restored this chat from a snapshot.';

              const restoredSummary = summary
                ? [
                    {
                      chatId: storedMessages.messages[snapshotIndex].id,
                      type: 'chatSummary',
                      summary,
                    } satisfies ContextAnnotation,
                  ]
                : [];

              /*
               * Both shapes written. `annotations` still carries the v4 sentinels
               * and the summary because the v4 readers have not moved yet;
               * metadata.flags and the data-chatSummary part are what v5 reads.
               */
              const restoredParts: AnyPart[] = [
                { type: 'text', text: restoredAssistantText },
                ...(summary
                  ? [
                      {
                        type: 'data-chatSummary',
                        data: {
                          chatId: storedMessages.messages[snapshotIndex].id,
                          summary,
                        },
                      },
                    ]
                  : []),
              ];

              filteredMessages = [
                createMessage({
                  id: generateId(),
                  role: 'user',
                  text: `Restore project from snapshot`,
                  flags: ['no-store', 'hidden'],
                }) as UIMessage,
                {
                  ...(createMessage({
                    id: storedMessages.messages[snapshotIndex].id,
                    role: 'assistant',
                    text: restoredAssistantText,
                    flags: ['no-store'],
                  }) as UIMessage),

                  /*
                   * v5 removed UIMessage.annotations, so the summary now travels
                   * as a data-chatSummary part (above) and the 'no-store' flag
                   * as metadata.flags (set by createMessage). The legacy
                   * `annotations` mirror is preserved so a downgrade still
                   * works, which is why this object literal is cast.
                   */
                  parts: restoredParts as unknown as UIMessage['parts'],
                  annotations: ['no-store', ...restoredSummary],
                } as unknown as UIMessage,

                ...filteredMessages,
              ];
            }

            if (plan && !plan.replay) {
              if (plan.restore && switchedChat) {
                await restoreSnapshot(validSnapshot, isCurrentLoad, storedMessages.id);

                if (!isCurrentLoad()) {
                  return;
                }

                void settleWorkspace();
              }

              archivedMessages = storedMessages.messages;
              filteredMessages = threadOpenedMessages(
                storedMessages.messages[storedMessages.messages.length - 1].id,
                threadSummary(storedMessages.messages),
              );
            }

            if (plan && workspace && switchedChat) {
              if (plan.restore) {
                workspaceKnownRef.current = true;
              } else if (!workspace.unsure) {
                try {
                  const complete = await workbenchStore.loadTree(isCurrentLoad);

                  // A listing that finishes after a switch speaks for the thread that was left, not this one.
                  if (!isCurrentLoad()) {
                    return;
                  }

                  workspaceKnownRef.current = complete;
                } catch (error) {
                  logStore.logError('Failed to list the project workspace', error);
                }

                if (!isCurrentLoad()) {
                  return;
                }
              }
            }

            if ((plan ? plan.restore : startingIdx >= 0) && switchedChat) {
              // Existing import setup actions are already handled by the message parser.
              const hasSetupActions = filteredMessages.some(
                (message) =>
                  message.role === 'assistant' &&
                  /<boltAction\b[^>]*\btype\s*=\s*["']start["']/.test(getMessageText(message)),
              );

              if (!hasSetupActions) {
                const files = Object.entries(validSnapshot.files).flatMap(([path, file]) => {
                  const relativePath = path.startsWith(`${WORK_DIR}/`) ? path.slice(WORK_DIR.length + 1) : path;
                  return file?.type === 'file' && !relativePath.split('/').includes('node_modules')
                    ? [{ path: relativePath, content: file.content }]
                    : [];
                });

                const commands = await detectProjectCommands(files);

                /*
                 * Remote chats always store runtime: 'remote'; WebContainer chats store none. Remote projects with a
                 * run.json are started by the Run button, and their files persist on the per-chat sandbox volume
                 * (services/runtime/src/docker-provider.ts Mounts), so skipping the auto-install is safe.
                 */
                const isRemote = storedMessages.metadata?.runtime === 'remote';
                const hasRunConfig = files.some((file) => file.path === '.rakit/run.json');

                if ((commands.setupCommand || commands.startCommand) && !(isRemote && hasRunConfig)) {
                  restoredProject = commands;
                }
              }
            }

            if (!isCurrentLoad()) {
              return;
            }

            loadedChatIdRef.current = storedMessages.id;
            setArchivedMessages(archivedMessages);
            setChatChanged(switchedChat);
            setRestoredProject(restoredProject);
            setInitialMessages(filteredMessages);

            setUrlId(storedMessages.urlId);
            description.set(storedMessages.description);
            chatId.set(storedMessages.id);

            const lastLoaded = storedMessages.messages[storedMessages.messages.length - 1];
            lastStoredRef.current = lastLoaded
              ? {
                  chatId: storedMessages.id,
                  messageId: lastLoaded.id,

                  // Without a downloaded snapshot, the thread's own summary keeps the next upload from dropping it.
                  summary: plan && !plan.restore ? threadSummary(storedMessages.messages) : summary,
                }
              : undefined;
            chatMetadata.set(storedMessages.metadata);
          } else {
            navigate('/', { replace: true });
          }

          setReady(true);
        })
        .catch(async (error) => {
          if (!isCurrentLoad()) {
            return;
          }

          console.error(error);

          logStore.logError('Failed to load chat messages or snapshot', error);
          toast.error('Failed to load chat: ' + (error instanceof Error ? error.message : 'Unknown error'));

          try {
            // A shared Remote workspace is the project's files, not this browser's: a failed load leaves it alone.
            if (!shared || (await runtime).kind === 'webcontainer') {
              await serializeFilesystemTransition(async () => {
                if (isCurrentLoad()) {
                  await workbenchStore.resetWorkbench(isCurrentLoad);
                }
              });
            }
          } catch (resetError) {
            logStore.logError('Failed to reset the workbench after a chat load error', resetError);
          }

          if (!isCurrentLoad()) {
            return;
          }

          loadedChatIdRef.current = undefined;
          routeHandoffChatIdRef.current = undefined;
          setInitialMessages([]);
          setArchivedMessages([]);
          setRestoredProject(undefined);
          setChatChanged(true);
          setUrlId(undefined);
          description.set(undefined);
          chatId.set(undefined);
          chatMetadata.set(undefined);
          setReady(true);
        });
    } else {
      /*
       * Persistence claims a chat before its first response finishes, while
       * navigation remains deferred on `/`. A home query refresh is still
       * that live chat and must not cancel its generation or clear its files.
       */
      if (pendingChatNavigationRef.current?.id === loadedChatIdRef.current && loadedChatIdRef.current) {
        setChatChanged(false);
        setReady(true);

        return cleanup;
      }

      const projectParam = searchParams.get('project');
      const otherProject = enteredOtherProject(projectParam ?? undefined);

      if (!(shared && projectParam)) {
        leaveProject();
      }

      workspaceKnownRef.current = !(shared && projectParam);

      // Clean reset when switching to a fresh chat (e.g., /)
      const leftChat = loadedChatIdRef.current !== undefined;

      if ((leftChat || otherProject) && runtimeKind.get() === 'remote') {
        page.reload();
        return cleanup;
      }

      if (leftChat) {
        loadedChatIdRef.current = undefined;
      }

      setReady(false);

      /*
       * A new thread in an existing project takes the same decision as any thread, with no messages of its own: a
       * holder on a fresh volume gets the project snapshot back instead of an empty workdir that its first save would
       * upload over the project's. Its writes queue behind the reset below (serializeFilesystemTransition).
       */
      const openingProject =
        shared && projectParam
          ? (async () => {
              const workspace = await openThreadWorkspace({ projectId: projectParam });

              if (!isCurrentLoad()) {
                return;
              }

              // Any thread serves the project's snapshot; a new thread has none of its own yet.
              const { plan, snapshot, snapshotChatId } = await planSharedWorkspace(
                db,
                workspace,
                [],
                async () => (await listThreads(projectParam))[0]?.id,
              );

              if (!isCurrentLoad()) {
                return;
              }

              if (plan.restore) {
                await restoreSnapshot(snapshot, isCurrentLoad, snapshotChatId);

                if (isCurrentLoad()) {
                  workspaceKnownRef.current = true;
                  void settleWorkspace();
                }
              } else if (!workspace.unsure) {
                const complete = await workbenchStore.loadTree(isCurrentLoad);

                if (isCurrentLoad()) {
                  workspaceKnownRef.current = complete;
                }
              }
            })().catch((error) => logStore.logError('Failed to open the project', error))
          : undefined;

      void serializeFilesystemTransition(async () => {
        if (leftChat && isCurrentLoad()) {
          await workbenchStore.resetWorkbench(isCurrentLoad);
        }
      })
        .then(() => openingProject)
        .then(() => {
          if (isCurrentLoad()) {
            setReady(true);
          }
        })
        .catch((error) => {
          logStore.logError('Failed to empty the workbench', error);

          if (isCurrentLoad()) {
            setReady(true);
          }
        });

      setChatChanged(leftChat);
      setArchivedMessages([]);
      setInitialMessages([]);
      setRestoredProject(undefined);
      setUrlId(undefined);
      description.set(undefined);
      chatId.set(undefined);
      chatMetadata.set(undefined);
    }

    return cleanup;
  }, [loadHistory, mixedId, db, navigate, searchParams]); // Added db, navigate, searchParams dependencies

  const takeSnapshot = useCallback(
    async (chatRecordId: string, chatIdx: string, files: FileMap, chatSummary?: string) => {
      if (!chatRecordId || !db) {
        return;
      }

      const serverMode = isServerHistory(db);

      // A shared project's snapshot is the workspace of its lease holder, and only once the map mirrors all of it.
      if (serverMode && ((currentProject.get() && !holdsLease()) || !workspaceKnownRef.current)) {
        return;
      }

      const container = serverMode ? await runtime : undefined;

      let snapshotFiles = files;

      if (container) {
        let filled;

        try {
          filled = await fillBinaryContents(files, container.fs, container.workdir);
        } catch (error) {
          // The sandbox does not answer (stopped while this page is in the background): the stored snapshot stays as it is.
          console.warn('Snapshot not saved: the workspace does not answer', error);
          return;
        }

        snapshotFiles = filled.files;

        if (filled.skipped.length > 0) {
          warnOnce(
            `${chatRecordId}:binary`,
            `Not saved to server (too large): ${filled.skipped.map((path) => path.split('/').pop()).join(', ')}`,
          );
        }
      }

      const snapshot: Snapshot = {
        chatIndex: chatIdx,
        files: snapshotFiles,
        summary: chatSummary,
      };

      // localStorage.setItem(`snapshot:${id}`, JSON.stringify(snapshot)); // Remove localStorage usage
      try {
        const payloadHash = serverMode ? await sha256Hex(JSON.stringify(snapshot)) : undefined;

        if (!payloadHash || uploadedSnapshotHash.get(chatRecordId) !== payloadHash) {
          await setSnapshot(db, chatRecordId, snapshot);

          if (payloadHash) {
            uploadedSnapshotHash.set(chatRecordId, payloadHash);
            void settleWorkspace();
          }
        }
      } catch (error) {
        console.error('Failed to save snapshot:', error);
        toast.error('Failed to save chat snapshot.');
        throw error;
      }

      if (!container) {
        return;
      }

      try {
        const hash = await gitStateHash(container.fs, container.workdir);

        if (hash === null || uploadedGitHash.get(chatRecordId) === hash) {
          return;
        }

        const archive = await captureGitArchive(container.fs, container.workdir);

        if (archive && 'tooLarge' in archive) {
          warnOnce(`${chatRecordId}:git`, 'Git history is over 50 MB and was not saved to server.');
        } else if (archive) {
          await setGitArchive(db, chatRecordId, archive.bytes);
        }

        // Recorded for over-cap too, so an unchanged oversized .git is not re-zipped on every save.
        if (archive) {
          uploadedGitHash.set(chatRecordId, archive.hash);
        }
      } catch (error) {
        // Hash stays unrecorded, so the next snapshot retries the upload.
        console.error('Failed to save git history:', error);
        toast.error('Failed to save git history to server.');
      }
    },
    [db],
  );

  useEffect(() => {
    /*
     * Only the loading hook autosaves, and not while a chat is being loaded or
     * switched: the workbench is reset/restored then and chatId is still the old
     * chat, so a save would overwrite that chat's snapshot with partial files.
     */
    if (!loadHistory || !ready || !db || !isServerHistory(db) || !openChatId) {
      return undefined;
    }

    return startAutoSnapshot({
      save: async () => {
        // Never mid-replay: the snapshot would hold half-applied actions.
        await workbenchStore.waitForExecutionQueue();

        const last = lastStoredRef.current;

        if (last?.chatId === openChatId && chatId.get() === openChatId && loadedChatIdRef.current === openChatId) {
          await takeSnapshot(openChatId, last.messageId, workbenchStore.files.get(), last.summary);
        }
      },
      subscribeFiles: (cb) => workbenchStore.files.listen(cb),
      gitHash: async () => {
        const container = await runtime;
        return gitStateHash(container.fs, container.workdir);
      },
    });
  }, [loadHistory, ready, openChatId, takeSnapshot]);

  const restoreSnapshot = useCallback(
    async (snapshot?: Snapshot, isCurrentLoad: () => boolean = () => true, chatRecordId?: string) => {
      await serializeFilesystemTransition(async () => {
        // const snapshotStr = localStorage.getItem(`snapshot:${id}`); // Remove localStorage usage
        const container = await runtime;

        if (!isCurrentLoad()) {
          return;
        }

        const validSnapshot = snapshot || { chatIndex: '', files: {} };

        if (!validSnapshot?.files) {
          return;
        }

        const entries = Object.entries(validSnapshot.files);
        const directories = new Set<string>();
        const restoredFiles: FileMap = {};

        const getContainerPath = (filePath: string) => {
          const workdirPrefix = `${container.workdir}/`;

          // Snapshots can list the workdir itself; stripping its slash would create a stray home/project inside it.
          if (filePath === container.workdir) {
            return '';
          }

          if (filePath.startsWith(workdirPrefix)) {
            return filePath.slice(workdirPrefix.length);
          }

          /*
           * WebContainer filesystem methods resolve paths relative to the project
           * workdir; a leading slash would instead target the container root.
           */
          return filePath.replace(/^\/+/, '');
        };

        for (const [filePath, value] of entries) {
          if (value?.type === 'folder' && getContainerPath(filePath)) {
            const relativePath = getContainerPath(filePath);
            await container.fs.mkdir(relativePath, { recursive: true });
            directories.add(relativePath);
            restoredFiles[`${container.workdir}/${relativePath}`] = value;

            if (!isCurrentLoad()) {
              return;
            }
          }
        }

        for (const [filePath, value] of entries) {
          /*
           * The file watcher keeps binary files without their bytes (content ''). Writing them back would replace
           * real files (e.g. build output on a Remote sandbox's volume) with empty ones that tools treat as valid.
           */
          if (value?.type === 'file' && !(value.isBinary && !value.content)) {
            const relativePath = getContainerPath(filePath);
            const parent = relativePath.slice(0, Math.max(0, relativePath.lastIndexOf('/')));

            if (parent && !directories.has(parent)) {
              await container.fs.mkdir(parent, { recursive: true });
              directories.add(parent);

              if (!isCurrentLoad()) {
                return;
              }
            }

            if (value.isBinary) {
              const binaryContent = Uint8Array.from(atob(value.content), (character) => character.charCodeAt(0));
              await container.fs.writeFile(relativePath, binaryContent);
            } else {
              await container.fs.writeFile(relativePath, value.content, { encoding: 'utf8' });
            }

            restoredFiles[`${container.workdir}/${relativePath}`] = value;

            if (!isCurrentLoad()) {
              return;
            }
          }
        }

        if (db && chatRecordId && isServerHistory(db)) {
          try {
            const archive = await getGitArchive(db, chatRecordId);

            if (!isCurrentLoad()) {
              return;
            }

            // Seed the uploaded hash so the next save does not send the same .git straight back.
            if (archive && (await restoreGitArchive(container.fs, container.workdir, archive))) {
              const hash = await gitStateHash(container.fs, container.workdir);

              if (hash) {
                uploadedGitHash.set(chatRecordId, hash);
              }
            }
          } catch (error) {
            console.error('Failed to restore git history:', error);
            toast.error('Failed to restore git history from server.');
          }
        }

        workbenchStore.files.set({ ...workbenchStore.files.get(), ...restoredFiles });
      });
    },
    [],
  );

  return {
    ready,
    initialMessages,
    archivedMessages,
    restoredProject,
    chatChanged,
    updateChatMestaData: async (metadata: IChatMetadata) => {
      const id = chatId.get();

      if (!db || !id) {
        return;
      }

      try {
        await setMessages(db, id, initialMessages, urlId, description.get(), undefined, metadata);
        chatMetadata.set(metadata);
      } catch (error) {
        toast.error('Failed to update chat metadata');
        console.error(error);
      }
    },
    storeMessageHistory: (messages: UIMessage[], isStreaming = false) => {
      if (!persistenceMountedRef.current || persistenceRouteRef.current !== mixedId) {
        return Promise.resolve();
      }

      const messageHistoryGeneration = messageHistoryGenerationRef.current;

      const persistMessageHistory = async () => {
        if (!db || messages.length === 0 || messageHistoryGeneration !== messageHistoryGenerationRef.current) {
          return;
        }

        const { firstArtifact } = workbenchStore;
        messages = messages.filter((m) => !hasMessageFlag(m, 'no-store'));

        if (messages.length === 0) {
          return;
        }

        let _urlId = urlId;

        if (!urlId && firstArtifact?.id) {
          _urlId = firstArtifact.id;
        }

        let chatSummary: string | undefined = undefined;

        const lastMessage = messages[messages.length - 1];

        if (lastMessage.role === 'assistant') {
          const chatSummaryAnnotation = getMessageAnnotations(lastMessage).find(
            (annotation) => annotation.type === 'chatSummary',
          );

          if (chatSummaryAnnotation) {
            chatSummary = chatSummaryAnnotation.summary as string;
          }
        }

        if (!description.get() && workbenchStore.chatTitle) {
          description.set(workbenchStore.chatTitle);
        }

        // Ensure chatId.get() is used here as well
        const creatingNewChat = initialMessages.length === 0 && !chatId.get();

        let createdChat: { id: string; urlId?: string } | undefined;
        let ownsChatCreation = false;

        if (creatingNewChat) {
          let creationPromise = pendingChatCreationRef.current;

          if (!creationPromise) {
            ownsChatCreation = true;

            // A chat started on the Remote runtime stays a Remote project when it is reopened.
            chatMetadata.set(withActiveRuntime(chatMetadata.get()));

            creationPromise = createChatWithNextId(
              db,
              [...archivedMessages, ...messages],
              _urlId,
              description.get(),
              chatMetadata.get(),
              Boolean(_urlId),
            );
            pendingChatCreationRef.current = creationPromise;
          }

          try {
            createdChat = await creationPromise;
          } finally {
            if (ownsChatCreation && pendingChatCreationRef.current === creationPromise) {
              pendingChatCreationRef.current = undefined;
            }
          }

          if (messageHistoryGeneration !== messageHistoryGenerationRef.current) {
            return;
          }

          _urlId = createdChat.urlId;

          if (ownsChatCreation) {
            const nextId = createdChat.id;
            _urlId = createdChat.urlId;

            chatId.set(nextId);

            /*
             * Claimed before navigating: the messages on screen already belong to
             * this chat, so the re-run that the new route triggers must not be read
             * as a switch away from it.
             */
            loadedChatIdRef.current = nextId;
            setUrlId(_urlId);

            pendingChatNavigationRef.current = { id: nextId, urlId: _urlId };
          }
        }

        // Ensure chatId.get() is used for the final setMessages call
        const finalChatId = createdChat?.id ?? chatId.get();

        if (!finalChatId) {
          console.error('Cannot save messages, chat ID is not set.');
          toast.error('Failed to save chat messages: Chat ID missing.');

          return;
        }

        if (!createdChat || !ownsChatCreation) {
          await setMessages(
            db,
            finalChatId,
            [...archivedMessages, ...messages],
            _urlId,
            description.get(),
            undefined,
            chatMetadata.get(),
          );
        }

        /*
         * The IndexedDB write may finish after a route change; invalidate its
         * cache as soon as it commits even when this job is now stale.
         */
        invalidateChatCache(finalChatId);
        lastStoredRef.current = {
          chatId: finalChatId,
          messageId: messages[messages.length - 1].id,
          summary:
            chatSummary ?? (lastStoredRef.current?.chatId === finalChatId ? lastStoredRef.current.summary : undefined),
        };

        if (urlId) {
          invalidateChatCache(urlId);
        }

        if (messageHistoryGeneration !== messageHistoryGenerationRef.current) {
          return;
        }

        if (!isStreaming) {
          /*
           * Final file actions and assistant tool calls must finish before the
           * snapshot is captured, otherwise a newer chat record can point at an
           * older or empty filesystem snapshot after reload.
           */
          await workbenchStore.waitForExecutionQueue();

          if (messageHistoryGeneration !== messageHistoryGenerationRef.current) {
            return;
          }

          await takeSnapshot(finalChatId, messages[messages.length - 1].id, workbenchStore.files.get(), chatSummary);
          invalidateChatCache(finalChatId);

          if (_urlId) {
            invalidateChatCache(_urlId);
          }
        }

        if (!isStreaming && pendingChatNavigationRef.current?.id === finalChatId) {
          const pendingNavigation = pendingChatNavigationRef.current;
          pendingChatNavigationRef.current = undefined;
          routeHandoffChatIdRef.current = pendingNavigation.id;
          navigateChat(pendingNavigation.urlId || pendingNavigation.id, navigate);
        }
      };

      return messageHistoryQueue.submit(persistMessageHistory, isStreaming);
    },
    duplicateCurrentChat: async (listItemId: string) => {
      if (!db || (!mixedId && !listItemId)) {
        return;
      }

      try {
        const newId = await duplicateChat(db, mixedId || listItemId);
        navigate(`/chat/${newId}`);
        toast.success('Chat duplicated successfully');
      } catch (error) {
        toast.error('Failed to duplicate chat');
        console.log(error);
      }
    },
    importChat: async (
      description: string,
      messages: UIMessage[],
      metadata?: IChatMetadata,
      options?: { workdirReady?: boolean },
    ) => {
      if (!db) {
        return;
      }

      try {
        const newId = await createChatFromMessages(db, description, messages, withActiveRuntime(metadata));
        workdirHandoff = options?.workdirReady ? newId : undefined;
        navigate(`/chat/${newId}`);
        toast.success('Chat imported successfully');
      } catch (error) {
        if (error instanceof Error) {
          toast.error('Failed to import chat: ' + error.message);
        } else {
          toast.error('Failed to import chat');
        }
      }
    },
    exportChat: async (id = urlId ?? mixedId ?? chatId.get()) => {
      if (!db || !id) {
        return;
      }

      /*
       * Raw read on purpose: this is a backup, so it must reproduce the stored
       * record exactly rather than a migrated view of it.
       */
      const chat = (await getMessagesByIdRaw(db, id)) || (await getMessagesByUrlIdRaw(db, id));

      const chatData = {
        messages: chat.messages,
        description: chat.description,
        exportDate: new Date().toISOString(),
      };

      const blob = new Blob([JSON.stringify(chatData, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `chat-${new Date().toISOString()}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    },
  };
}

function navigateChat(nextId: string, navigate: NavigateFunction) {
  const url = new URL(window.location.href);
  url.pathname = `/chat/${nextId}`;

  navigate(`${url.pathname}${url.search}${url.hash}`, { replace: true });
}
