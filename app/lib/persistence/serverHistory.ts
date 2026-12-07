/**
 * Browser side of server chat history (/api/history). db.ts dispatches here for signed-in users.
 */

import type { UIMessage } from 'ai';
import { toast } from 'react-toastify';
import type { IChatMetadata } from './db';
import type { Snapshot } from './types';
import type { ChatHistoryItem } from './useChatHistory';

export type ServerChat = ChatHistoryItem & { urlId: string; revision: number };
export type ServerChatSummary = Omit<ServerChat, 'messages'>;
export type BlobKind = 'snapshot' | 'git';

// Last revision seen per chat id; setMessages sends it so the server can detect a write from another browser.
const revisions = new Map<string, number>();

const chatPath = (id: string) => `/api/history/${encodeURIComponent(id)}`;

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/** Throws on any non-2xx except a 404 when `allowMissing`, which returns undefined. */
async function send(url: string, init?: RequestInit, allowMissing = false): Promise<Response | undefined> {
  const response = await fetch(url, init);

  if (response.ok) {
    return response;
  }

  if (allowMissing && response.status === 404) {
    return undefined;
  }

  if (response.status === 413) {
    toast.error('Chat too large to save to server.');
  }

  const { error } = (await response.json().catch(() => ({}))) as { error?: string };
  throw Object.assign(new Error(error || `History request failed (${response.status})`), { status: response.status });
}

function remember(chat: ServerChat): ServerChat {
  // Revisions only grow, so a slow response never moves the base backwards.
  revisions.set(chat.id, Math.max(chat.revision, revisions.get(chat.id) ?? 0));
  return chat;
}

export async function listChats(): Promise<ServerChatSummary[]> {
  return (await send('/api/history'))!.json();
}

export async function getChat(idOrUrlId: string): Promise<ServerChat | undefined> {
  const response = await send(chatPath(idOrUrlId), undefined, true);
  return response ? remember(await response.json()) : undefined;
}

export async function createChat(input: {
  messages: UIMessage[];
  urlId?: string;
  description?: string;
  metadata?: IChatMetadata;
  timestamp?: string;
  importKey?: string;
}): Promise<ServerChat> {
  const post = () => send('/api/history', jsonInit('POST', input));

  // 409 = another create took the same urlId between the server's check and insert; a retry picks the next one.
  const response = await post().catch((error) => (error.status === 409 ? post() : Promise.reject(error)));

  return remember(await response!.json());
}

/** Idempotent per (user, importKey): re-sending a chat already imported returns the existing one with `existed: true`. */
export async function importChat(chat: ChatHistoryItem, importKey: string): Promise<{ id: string; existed: boolean }> {
  const { urlId, description, metadata, timestamp, messages } = chat;
  const created = await createChat({ messages, urlId, description, metadata, timestamp, importKey });

  return { id: created.id, existed: (created as { existed?: boolean }).existed === true };
}

export async function updateChat(
  id: string,
  patch: { messages?: UIMessage[]; description?: string; metadata?: IChatMetadata },
): Promise<void> {
  const baseRevision = revisions.get(id) ?? (await getChat(id))?.revision;

  if (baseRevision === undefined) {
    throw new Error('Chat not found');
  }

  const response = await send(chatPath(id), jsonInit('PUT', { ...patch, baseRevision }));
  const { chat, conflict } = (await response!.json()) as { chat: ServerChat; conflict: boolean };
  remember(chat);

  if (conflict) {
    toast.warning('This project was changed in another browser; this save replaced it.');
  }
}

export async function deleteChat(id: string): Promise<void> {
  await send(chatPath(id), { method: 'DELETE' });
  revisions.delete(id);
}

/** Server-side copy of a chat (and its snapshot/git blobs). Returns the new chat's urlId. */
export async function copyChat(
  id: string,
  copy: { description: string; messages?: UIMessage[]; metadata?: IChatMetadata },
): Promise<string> {
  const response = await send(chatPath(id), jsonInit('POST', { copy }));
  return remember(await response!.json()).urlId;
}

export async function getBlob(chatId: string, kind: BlobKind): Promise<Uint8Array | undefined> {
  const response = await send(`${chatPath(chatId)}/${kind}`, undefined, true);
  return response ? new Uint8Array(await response.arrayBuffer()) : undefined;
}

export async function putBlob(chatId: string, kind: BlobKind, bytes: Uint8Array): Promise<void> {
  await send(`${chatPath(chatId)}/${kind}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes as BodyInit,
  });
}

export async function getSnapshot(chatId: string): Promise<Snapshot | undefined> {
  const bytes = await getBlob(chatId, 'snapshot');

  if (!bytes) {
    return undefined;
  }

  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));

  return new Response(stream).json();
}

export async function setSnapshot(chatId: string, snapshot: Snapshot): Promise<void> {
  const stream = new Blob([JSON.stringify(snapshot)]).stream().pipeThrough(new CompressionStream('gzip'));

  await putBlob(chatId, 'snapshot', new Uint8Array(await new Response(stream).arrayBuffer()));
}
