/**
 * Functions for managing chat data in IndexedDB (or server history for signed-in users)
 */

import type { UIMessage } from 'ai';
import { deleteById, getAll, getMessagesByIdRaw, isServerHistory, type HistoryDb, type IChatMetadata } from './db';
import * as server from './serverHistory';

export interface Chat {
  id: string;
  description?: string;
  messages: UIMessage[];
  timestamp: string;
  urlId?: string;
  metadata?: IChatMetadata;
}

/**
 * Get all chats from the database
 * @param db The IndexedDB database instance
 * @returns A promise that resolves to an array of chats
 */
export async function getAllChats(db: HistoryDb): Promise<Chat[]> {
  if (isServerHistory(db)) {
    /*
     * The list carries no messages; callers here (export, stats, Data tab) need them.
     * shortcut: one request per chat; add a bulk export endpoint if exports get slow.
     */
    const summaries = await getAll(db);
    const results = await Promise.allSettled(summaries.map((summary) => getMessagesByIdRaw(db, summary.id)));

    results.forEach((result, i) => {
      if (result.status === 'rejected') {
        console.error(`getAllChats: could not load chat ${summaries[i].id}`, result.reason);
      }
    });

    return results.flatMap((result) => (result.status === 'fulfilled' && result.value ? [result.value] : []));
  }

  console.log(`getAllChats: Using database '${db.name}', version ${db.version}`);

  return new Promise((resolve, reject) => {
    try {
      const transaction = db.transaction(['chats'], 'readonly');
      const store = transaction.objectStore('chats');
      const request = store.getAll();

      request.onsuccess = () => {
        const result = request.result || [];
        console.log(`getAllChats: Found ${result.length} chats in database '${db.name}'`);
        resolve(result);
      };

      request.onerror = () => {
        console.error(`getAllChats: Error querying database '${db.name}':`, request.error);
        reject(request.error);
      };
    } catch (err) {
      console.error(`getAllChats: Error creating transaction on database '${db.name}':`, err);
      reject(err);
    }
  });
}

/**
 * Get a chat by ID
 * @param db The IndexedDB database instance
 * @param id The ID of the chat to get
 * @returns A promise that resolves to the chat or null if not found
 */
export async function getChatById(db: HistoryDb, id: string): Promise<Chat | null> {
  if (isServerHistory(db)) {
    return (await getMessagesByIdRaw(db, id)) || null;
  }

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['chats'], 'readonly');
    const store = transaction.objectStore('chats');
    const request = store.get(id);

    request.onsuccess = () => {
      resolve(request.result || null);
    };

    request.onerror = () => {
      reject(request.error);
    };
  });
}

/**
 * Save a chat to the database
 * @param db The IndexedDB database instance
 * @param chat The chat to save
 * @returns A promise that resolves to the saved chat's id (a new id on the server)
 */
export async function saveChat(db: HistoryDb, chat: Chat): Promise<string> {
  if (isServerHistory(db)) {
    // Imports become new server chats; the server assigns the id and a unique urlId.
    const { messages, urlId, description, metadata, timestamp } = chat;

    return (await server.createChat({ messages, urlId, description, metadata, timestamp })).id;
  }

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['chats'], 'readwrite');
    const store = transaction.objectStore('chats');
    const request = store.put(chat);

    request.onsuccess = () => {
      resolve(chat.id);
    };

    request.onerror = () => {
      reject(request.error);
    };
  });
}

/**
 * Delete a chat by ID
 * @param db The IndexedDB database instance
 * @param id The ID of the chat to delete
 * @returns A promise that resolves when the chat is deleted
 */
export async function deleteChat(db: HistoryDb, id: string): Promise<void> {
  if (isServerHistory(db)) {
    return deleteById(db, id);
  }

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['chats'], 'readwrite');
    const store = transaction.objectStore('chats');
    const request = store.delete(id);

    request.onsuccess = () => {
      resolve();
    };

    request.onerror = () => {
      reject(request.error);
    };
  });
}

/**
 * Delete all chats
 * @param db The IndexedDB database instance
 * @returns A promise that resolves when all chats are deleted
 */
export async function deleteAllChats(db: HistoryDb): Promise<void> {
  if (isServerHistory(db)) {
    return getAll(db).then(async (chats) => {
      for (const chat of chats) {
        await deleteById(db, chat.id);
      }
    });
  }

  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['chats'], 'readwrite');
    const store = transaction.objectStore('chats');
    const request = store.clear();

    request.onsuccess = () => {
      resolve();
    };

    request.onerror = () => {
      reject(request.error);
    };
  });
}
