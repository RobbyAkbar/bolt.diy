import { atom } from 'nanostores';

export type RuntimeKindChoice = 'webcontainer' | 'remote';

/** The runtime the next new chat starts with. Existing chats keep theirs in chat metadata. */
export const NEXT_RUNTIME_KEY = 'bolt_next_runtime';

/** Which runtime this page resolved to; set once by `~/lib/runtime-adapter`. */
export const runtimeKind = atom<RuntimeKindChoice>('webcontainer');

/** Whether the runtime service is reachable from this page (only through Caddy, never on 127.0.0.1:5173). */
export const remoteRuntimeAvailable = atom(false);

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

  await updateChatMetadata(db, chat.id, { ...chat.metadata, runtime: kind === 'remote' ? 'remote' : undefined });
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

  return wanted === 'remote' && (await available()) ? 'remote' : 'webcontainer';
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
