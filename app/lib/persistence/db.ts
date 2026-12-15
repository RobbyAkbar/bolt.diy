import type { UIMessage } from 'ai';
import { toast } from 'react-toastify';
import { migrateLegacyMessages } from './messageMigration';
import * as server from './serverHistory';
import type { Snapshot } from './types'; // Import Snapshot type
import type { ChatHistoryItem } from './useChatHistory';
import { currentProject, enterProject } from '~/lib/stores/project';
import { createScopedLogger } from '~/utils/logger';

export interface IChatMetadata {
  gitUrl?: string;
  gitBranch?: string;
  netlifySiteId?: string;

  /** Set when the project runs on the Remote runtime instead of WebContainer. */
  runtime?: 'remote';

  /** Random key of this project's Remote sandbox (chat ids are per-browser counters and get reused). */
  runtimeKey?: string;
}

const logger = createScopedLogger('ChatHistory');

/** Signed-in user's chats live on the server (/api/history); everyone else keeps IndexedDB. */
export type ServerHistory = { kind: 'server'; userId: string };
export type HistoryDb = IDBDatabase | ServerHistory;

export function isServerHistory(db: HistoryDb): db is ServerHistory {
  return 'kind' in db && db.kind === 'server';
}

let opened: Promise<HistoryDb | undefined> | undefined;

// this is used at the top level and never rejects; memoized, so callers must not close the result
export function openDatabase(): Promise<HistoryDb | undefined> {
  opened ??= resolveHistoryDb();
  return opened;
}

async function resolveHistoryDb(): Promise<HistoryDb | undefined> {
  // No browser (SSR, node): nothing to ask the server for, and IndexedDB reports itself unavailable.
  if (typeof indexedDB === 'undefined') {
    return openIndexedDb();
  }

  try {
    const response = await fetch('/api/history/me');

    if (response.ok) {
      const { userId } = (await response.json()) as { userId: string | null };
      return userId ? { kind: 'server', userId } : openIndexedDb();
    }
  } catch (error) {
    logger.error(error);
  }

  // Auth is configured but we are not signed in: writing to IndexedDB instead would hide chats from the server.
  toast.error('History unavailable — not signed in.');

  return undefined;
}

export async function openIndexedDb(): Promise<IDBDatabase | undefined> {
  if (typeof indexedDB === 'undefined') {
    console.error('indexedDB is not available in this environment.');
    return undefined;
  }

  return new Promise((resolve) => {
    const request = indexedDB.open('boltHistory', 2);

    request.onupgradeneeded = (event: IDBVersionChangeEvent) => {
      const db = (event.target as IDBOpenDBRequest).result;
      const oldVersion = event.oldVersion;

      if (oldVersion < 1) {
        if (!db.objectStoreNames.contains('chats')) {
          const store = db.createObjectStore('chats', { keyPath: 'id' });
          store.createIndex('id', 'id', { unique: true });
          store.createIndex('urlId', 'urlId', { unique: true });
        }
      }

      if (oldVersion < 2) {
        if (!db.objectStoreNames.contains('snapshots')) {
          db.createObjectStore('snapshots', { keyPath: 'chatId' });
        }
      }
    };

    request.onsuccess = (event: Event) => {
      resolve((event.target as IDBOpenDBRequest).result);
    };

    request.onerror = (event: Event) => {
      resolve(undefined);
      logger.error((event.target as IDBOpenDBRequest).error);
    };
  });
}

export async function getAll(db: HistoryDb): Promise<ChatHistoryItem[]> {
  if (isServerHistory(db)) {
    // Summaries only: the sidebar needs no messages; callers that do fetch each chat.
    return (await server.listChats()).map((summary) => ({ ...summary, messages: [] }));
  }

  return new Promise((resolve, reject) => {
    const transaction = db.transaction('chats', 'readonly');
    const store = transaction.objectStore('chats');
    const request = store.getAll();

    /*
     * Chats persisted by v4 have no `parts`. convertToModelMessages reads
     * message.parts directly, so anything handed to useChat must be migrated
     * first. migrateLegacyMessages is idempotent, so re-reading a chat that was
     * already migrated on disk is a no-op.
     */
    request.onsuccess = () =>
      resolve((request.result as ChatHistoryItem[]).map(migrateChatMessages) as ChatHistoryItem[]);
    request.onerror = () => reject(request.error);
  });
}

/*
 * Returns a migrated copy of a stored chat. The stored record is only ever
 * rewritten by an explicit write path, and the read-modify-write helpers plus
 * the export path use the *Raw readers so a pre-v7 chat keeps its original
 * shape on disk.
 */
export function migrateChatMessages(chat: ChatHistoryItem): ChatHistoryItem {
  if (!chat || !Array.isArray(chat.messages)) {
    return chat;
  }

  return { ...chat, messages: migrateLegacyMessages(chat.messages) } as ChatHistoryItem;
}

export async function setMessages(
  db: HistoryDb,
  id: string,
  messages: UIMessage[],
  urlId?: string,
  description?: string,
  timestamp?: string,
  metadata?: IChatMetadata,
): Promise<void> {
  if (isServerHistory(db)) {
    // The server keeps the urlId and timestamp it assigned at creation.
    return server.updateChat(id, { messages, description, metadata });
  }

  return new Promise((resolve, reject) => {
    const transaction = db.transaction('chats', 'readwrite');
    const store = transaction.objectStore('chats');

    if (timestamp && isNaN(Date.parse(timestamp))) {
      reject(new Error('Invalid timestamp'));
      return;
    }

    const request = store.put({
      id,
      messages,
      urlId,
      description,
      timestamp: timestamp ?? new Date().toISOString(),
      metadata,
    });

    transaction.oncomplete = () => resolve();
    request.onerror = () => reject(request.error);
    transaction.onerror = () => reject(transaction.error || request.error);
    transaction.onabort = () => reject(transaction.error || new Error('Chat message save was aborted'));
  });
}

export async function getMessages(db: HistoryDb, id: string): Promise<ChatHistoryItem> {
  if (isServerHistory(db)) {
    // The server resolves an id or a urlId in one lookup.
    return migrateChatMessages((await server.getChat(id)) as ChatHistoryItem);
  }

  return (await getMessagesById(db, id)) || (await getMessagesByUrlId(db, id));
}

export async function getMessagesByUrlId(db: HistoryDb, id: string): Promise<ChatHistoryItem> {
  return migrateChatMessages(await getMessagesByUrlIdRaw(db, id));
}

/*
 * Un-migrated read. Required by the single-chat export path, which must stay
 * lossless, and by the read-modify-write helpers below, which would otherwise
 * rewrite a pre-v7 chat's messages into the v5 shape and drop `content`,
 * `annotations` and any unknown fields from the original record.
 */
export async function getMessagesByUrlIdRaw(db: HistoryDb, id: string): Promise<ChatHistoryItem> {
  if (isServerHistory(db)) {
    return (await server.getChat(id)) as ChatHistoryItem;
  }

  return new Promise((resolve, reject) => {
    const transaction = db.transaction('chats', 'readonly');
    const store = transaction.objectStore('chats');
    const index = store.index('urlId');
    const request = index.get(id);

    request.onsuccess = () => resolve(request.result as ChatHistoryItem);
    request.onerror = () => reject(request.error);
  });
}

export async function getMessagesById(db: HistoryDb, id: string): Promise<ChatHistoryItem> {
  return migrateChatMessages(await getMessagesByIdRaw(db, id));
}

export async function getMessagesByIdRaw(db: HistoryDb, id: string): Promise<ChatHistoryItem> {
  if (isServerHistory(db)) {
    return (await server.getChat(id)) as ChatHistoryItem;
  }

  return new Promise((resolve, reject) => {
    const transaction = db.transaction('chats', 'readonly');
    const store = transaction.objectStore('chats');
    const request = store.get(id);

    request.onsuccess = () => resolve(request.result as ChatHistoryItem);
    request.onerror = () => reject(request.error);
  });
}

export async function deleteById(db: HistoryDb, id: string): Promise<void> {
  if (isServerHistory(db)) {
    // The server also removes the chat's snapshot and git archive.
    return server.deleteChat(id);
  }

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['chats', 'snapshots'], 'readwrite'); // Add snapshots store to transaction
    const chatStore = transaction.objectStore('chats');
    const snapshotStore = transaction.objectStore('snapshots');

    const deleteChatRequest = chatStore.delete(id);
    const deleteSnapshotRequest = snapshotStore.delete(id); // Also delete snapshot

    let chatDeleted = false;
    let snapshotDeleted = false;

    const checkCompletion = () => {
      if (chatDeleted && snapshotDeleted) {
        resolve(undefined);
      }
    };

    deleteChatRequest.onsuccess = () => {
      chatDeleted = true;
      checkCompletion();
    };
    deleteChatRequest.onerror = () => reject(deleteChatRequest.error);

    deleteSnapshotRequest.onsuccess = () => {
      snapshotDeleted = true;
      checkCompletion();
    };

    deleteSnapshotRequest.onerror = (event) => {
      if ((event.target as IDBRequest).error?.name === 'NotFoundError') {
        snapshotDeleted = true;
        checkCompletion();
      } else {
        reject(deleteSnapshotRequest.error);
      }
    };

    transaction.oncomplete = () => {
      // This might resolve before checkCompletion if one operation finishes much faster
    };
    transaction.onerror = () => reject(transaction.error);
  });
}

/**
 * Allocate the next numeric chat ID and persist the chat in one readwrite
 * transaction. IndexedDB serializes overlapping readwrite transactions, so a
 * concurrent creator observes the ID written by the previous transaction.
 */
export async function createChatWithNextId(
  db: HistoryDb,
  messages: UIMessage[],
  urlId?: string,
  description?: string,
  metadata?: IChatMetadata,
  ensureUrlId = false,
): Promise<{ id: string; urlId?: string }> {
  if (isServerHistory(db)) {
    // The server allocates the id and always makes the urlId unique.
    const created = await server.createChat({
      messages,
      urlId,
      description,
      metadata,
      projectId: currentProject.get()?.id,
    });

    const { id, urlId: finalUrlId } = created;

    if (created.projectId) {
      await enterProject(created.projectId);
    }

    return { id, urlId: finalUrlId };
  }

  return new Promise((resolve, reject) => {
    const transaction = db.transaction('chats', 'readwrite');
    const store = transaction.objectStore('chats');

    let created: { id: string; urlId?: string } | undefined;
    let highestId = 0;

    const usedUrlIds = new Set<string>();

    let scansRemaining = ensureUrlId ? 2 : 1;

    const finishScan = () => {
      scansRemaining--;

      if (scansRemaining > 0) {
        return;
      }

      const id = String(highestId + 1);
      const baseUrlId = urlId || id;

      let finalUrlId = urlId;

      if (ensureUrlId) {
        finalUrlId = baseUrlId;

        let suffix = 2;

        while (usedUrlIds.has(finalUrlId)) {
          finalUrlId = `${baseUrlId}-${suffix++}`;
        }
      }

      store.add({
        id,
        messages,
        urlId: finalUrlId,
        description,
        timestamp: new Date().toISOString(),
        metadata,
      });
      created = { id, urlId: finalUrlId };
    };

    const idCursorRequest = store.openKeyCursor();

    idCursorRequest.onsuccess = () => {
      const cursor = idCursorRequest.result;

      if (cursor) {
        highestId = Math.max(highestId, Number(cursor.key) || 0);
        cursor.continue();
      } else {
        finishScan();
      }
    };
    idCursorRequest.onerror = () => reject(idCursorRequest.error);

    if (ensureUrlId) {
      const urlIdIndex = store.index('urlId');
      const urlIdCursorRequest = urlIdIndex.openKeyCursor();

      urlIdCursorRequest.onsuccess = () => {
        const cursor = urlIdCursorRequest.result;

        if (cursor) {
          if (typeof cursor.key === 'string') {
            usedUrlIds.add(cursor.key);
          }

          cursor.continue();
        } else {
          finishScan();
        }
      };
      urlIdCursorRequest.onerror = () => reject(urlIdCursorRequest.error);
    }

    transaction.oncomplete = () => {
      if (created) {
        resolve(created);
      } else {
        reject(new Error('Chat creation transaction completed without creating a chat'));
      }
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('Chat creation was aborted'));
  });
}

export async function getUrlId(db: HistoryDb, id: string): Promise<string> {
  if (isServerHistory(db)) {
    // The server resolves urlId collisions when the chat is created.
    return id;
  }

  const idList = await getUrlIds(db);

  if (!idList.includes(id)) {
    return id;
  } else {
    let i = 2;

    while (idList.includes(`${id}-${i}`)) {
      i++;
    }

    return `${id}-${i}`;
  }
}

async function getUrlIds(db: IDBDatabase): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('chats', 'readonly');
    const store = transaction.objectStore('chats');
    const idList: string[] = [];

    const request = store.openCursor();

    request.onsuccess = (event: Event) => {
      const cursor = (event.target as IDBRequest<IDBCursorWithValue>).result;

      if (cursor) {
        idList.push(cursor.value.urlId);
        cursor.continue();
      } else {
        resolve(idList);
      }
    };

    request.onerror = () => {
      reject(request.error);
    };
  });
}

export async function forkChat(db: HistoryDb, chatId: string, messageId: string): Promise<string> {
  const chat = await getMessagesByIdRaw(db, chatId);

  if (!chat) {
    throw new Error('Chat not found');
  }

  // Find the index of the message to fork at
  const messageIndex = chat.messages.findIndex((msg) => msg.id === messageId);

  if (messageIndex === -1) {
    throw new Error('Message not found');
  }

  // Get messages up to and including the selected message
  const messages = chat.messages.slice(0, messageIndex + 1);
  const description = chat.description ? `${chat.description} (fork)` : 'Forked chat';

  if (isServerHistory(db)) {
    // `{}` rather than undefined: the server would otherwise copy the source's metadata (git url, Netlify site).
    return server.copyChat(chat.id, { description, messages, metadata: copyRuntime(chat.metadata) ?? {} });
  }

  return createChatFromMessages(db, description, messages, copyRuntime(chat.metadata));
}

/** A copy of a Remote project is a Remote project with its own, new sandbox. */
export function copyRuntime(metadata: IChatMetadata | undefined): IChatMetadata | undefined {
  return metadata?.runtime === 'remote' ? { runtime: 'remote', runtimeKey: crypto.randomUUID() } : undefined;
}

export async function duplicateChat(db: HistoryDb, id: string): Promise<string> {
  const chat = await getMessagesByIdRaw(db, id);

  if (!chat) {
    throw new Error('Chat not found');
  }

  const description = `${chat.description || 'Chat'} (copy)`;

  if (isServerHistory(db)) {
    return server.copyChat(chat.id, { description, metadata: copyRuntime(chat.metadata) ?? {} });
  }

  return createChatFromMessages(db, description, chat.messages, copyRuntime(chat.metadata));
}

export async function createChatFromMessages(
  db: HistoryDb,
  description: string,
  messages: UIMessage[],
  metadata?: IChatMetadata,
): Promise<string> {
  const created = await createChatWithNextId(db, messages, undefined, description, metadata, true);

  return created.urlId!;
}

export async function updateChatDescription(db: HistoryDb, id: string, description: string): Promise<void> {
  if (isServerHistory(db)) {
    if (!description.trim()) {
      throw new Error('Description cannot be empty');
    }

    await server.updateChat(id, { description });

    return;
  }

  const chat = await getMessagesByIdRaw(db, id);

  if (!chat) {
    throw new Error('Chat not found');
  }

  if (!description.trim()) {
    throw new Error('Description cannot be empty');
  }

  await setMessages(db, id, chat.messages, chat.urlId, description, chat.timestamp, chat.metadata);
}

export async function updateChatMetadata(
  db: HistoryDb,
  id: string,
  metadata: IChatMetadata | undefined,
): Promise<void> {
  if (isServerHistory(db)) {
    await server.updateChat(id, { metadata });
    return;
  }

  const chat = await getMessagesByIdRaw(db, id);

  if (!chat) {
    throw new Error('Chat not found');
  }

  await setMessages(db, id, chat.messages, chat.urlId, chat.description, chat.timestamp, metadata);
}

export async function getSnapshot(db: HistoryDb, chatId: string): Promise<Snapshot | undefined> {
  if (isServerHistory(db)) {
    return server.getSnapshot(chatId);
  }

  return new Promise((resolve, reject) => {
    const transaction = db.transaction('snapshots', 'readonly');
    const store = transaction.objectStore('snapshots');
    const request = store.get(chatId);

    request.onsuccess = () => resolve(request.result?.snapshot as Snapshot | undefined);
    request.onerror = () => reject(request.error);
  });
}

export async function setSnapshot(db: HistoryDb, chatId: string, snapshot: Snapshot): Promise<void> {
  if (isServerHistory(db)) {
    return server.setSnapshot(chatId, snapshot);
  }

  return new Promise((resolve, reject) => {
    const transaction = db.transaction('snapshots', 'readwrite');
    const store = transaction.objectStore('snapshots');
    const request = store.put({ chatId, snapshot });

    transaction.oncomplete = () => resolve();
    request.onerror = () => reject(request.error);
    transaction.onerror = () => reject(transaction.error || request.error);
    transaction.onabort = () => reject(transaction.error || new Error('Chat snapshot save was aborted'));
  });
}

export async function deleteSnapshot(db: HistoryDb, chatId: string): Promise<void> {
  if (isServerHistory(db)) {
    // The history API has no blob delete; deleteById removes blobs with their chat.
    throw new Error('Deleting a snapshot alone is not supported for server history');
  }

  return new Promise((resolve, reject) => {
    const transaction = db.transaction('snapshots', 'readwrite');
    const store = transaction.objectStore('snapshots');
    const request = store.delete(chatId);

    request.onsuccess = () => resolve();

    request.onerror = (event) => {
      if ((event.target as IDBRequest).error?.name === 'NotFoundError') {
        resolve();
      } else {
        reject(request.error);
      }
    };
  });
}

/** The project's .git as a zip; kept on the server only, IndexedDB has none. */
export async function getGitArchive(db: HistoryDb, chatId: string): Promise<Uint8Array | undefined> {
  return isServerHistory(db) ? server.getBlob(chatId, 'git') : undefined;
}

export async function setGitArchive(db: HistoryDb, chatId: string, bytes: Uint8Array): Promise<void> {
  if (isServerHistory(db)) {
    await server.putBlob(chatId, 'git', bytes);
  }
}
