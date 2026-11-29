import { atom } from 'nanostores';
import type { IChatMetadata } from '~/lib/persistence/db';

export type RuntimeKindChoice = 'webcontainer' | 'remote';

/** The runtime the next new chat starts with. Existing chats keep theirs in chat metadata. */
export const NEXT_RUNTIME_KEY = 'bolt_next_runtime';

/** Which runtime this page resolved to; set once by `~/lib/runtime-adapter`. */
export const runtimeKind = atom<RuntimeKindChoice>('webcontainer');

/** Whether the runtime service is reachable from this page (only through Caddy, never on 127.0.0.1:5173). */
export const remoteRuntimeAvailable = atom(false);

/** This project wants the Remote runtime but the service is unreachable, so it fell back to WebContainer. */
export const remoteRuntimeMissing = atom(false);

/** New projects (typed, starter templates, imported repos) inherit the runtime this page runs on. */
export function withActiveRuntime(metadata: IChatMetadata | undefined): IChatMetadata | undefined {
  if (runtimeKind.get() !== 'remote') {
    return metadata;
  }

  return { ...metadata, runtime: 'remote', runtimeKey: metadata?.runtimeKey ?? crypto.randomUUID() };
}

/** Indirection so tests can observe reloads. */
export const page = { reload: () => window.location.reload() };

/**
 * The runtime is chosen when the page loads. Opening a project that needs the other runtime needs a fresh page,
 * and so does leaving a Remote project: resetting the workbench in place would empty its persistent sandbox.
 */
export function needsFreshPage(targetRuntime: 'remote' | undefined, { leavingProject }: { leavingProject: boolean }) {
  const remoteNow = runtimeKind.get() === 'remote';
  const wantRemote = targetRuntime === 'remote' && remoteRuntimeAvailable.get();

  return (remoteNow && leavingProject) || wantRemote !== remoteNow;
}

let availability: Promise<boolean> | undefined;

export function checkRemoteRuntime(): Promise<boolean> {
  availability ??= fetch('/runtime/health')
    .then(async (res) => res.ok && (await res.text()) === 'ok')
    .catch(() => false)
    .then((ok) => {
      remoteRuntimeAvailable.set(ok);
      return ok;
    });

  return availability;
}

// Persistence is loaded lazily: useChatHistory imports the runtime, so a static import here would be a cycle.
async function readChatRuntimeFromDb(urlId: string): Promise<'remote' | undefined> {
  const { openDatabase, getMessages } = await import('~/lib/persistence/db');
  const db = await openDatabase();
  const chat = db ? await getMessages(db, urlId) : undefined;

  return chat?.metadata?.runtime;
}

async function writeChatRuntimeToDb(urlId: string, kind: RuntimeKindChoice) {
  const { openDatabase, getMessages, updateChatMetadata } = await import('~/lib/persistence/db');
  const db = await openDatabase();
  const chat = db ? await getMessages(db, urlId) : undefined;

  if (!db || !chat) {
    throw new Error('Chat not found');
  }

  const metadata = {
    ...chat.metadata,
    runtime: kind === 'remote' ? ('remote' as const) : undefined,
    runtimeKey: chat.metadata?.runtimeKey ?? (kind === 'remote' ? crypto.randomUUID() : undefined),
  };
  await updateChatMetadata(db, chat.id, metadata);

  // A save still in flight before the reload must not write the old metadata back.
  const { chatMetadata } = await import('~/lib/persistence/useChatHistory');
  chatMetadata.set(metadata);
}

const storageOrUndefined = () => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};

export async function resolveRuntimeKind({
  pathname = globalThis.location?.pathname ?? '/',
  storage = storageOrUndefined(),
  readChatRuntime = readChatRuntimeFromDb,
  available = checkRemoteRuntime,
}: {
  pathname?: string;
  storage?: Storage;
  readChatRuntime?: (urlId: string) => Promise<'remote' | undefined>;
  available?: () => Promise<boolean>;
} = {}): Promise<RuntimeKindChoice> {
  const chatUrlId = /^\/chat\/([^/]+)/.exec(pathname)?.[1];

  const wanted = chatUrlId
    ? await readChatRuntime(decodeURIComponent(chatUrlId)).catch(() => undefined)
    : storage?.getItem(NEXT_RUNTIME_KEY);

  const remote = wanted === 'remote' && (await available());
  remoteRuntimeMissing.set(wanted === 'remote' && !remote);

  return remote ? 'remote' : 'webcontainer';
}

export async function setRuntimeChoice(
  kind: RuntimeKindChoice,
  {
    chatUrlId,
    storage = storageOrUndefined(),
    writeChatRuntime = writeChatRuntimeToDb,
  }: {
    chatUrlId?: string;
    storage?: Storage;
    writeChatRuntime?: (urlId: string, kind: RuntimeKindChoice) => Promise<void>;
  } = {},
) {
  if (chatUrlId) {
    await writeChatRuntime(chatUrlId, kind);
  } else {
    storage?.setItem(NEXT_RUNTIME_KEY, kind);
  }
}
