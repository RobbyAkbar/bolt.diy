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

async function gzipJson(value: unknown): Promise<Blob> {
  return new Response(new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
}

/** Writes that carry messages go as multipart: `meta` JSON plus the gzipped `messages`; no Content-Type so fetch sets the boundary. */
async function multipartInit(method: string, meta: unknown, messages: UIMessage[]): Promise<RequestInit> {
  const body = new FormData();
  body.append('meta', JSON.stringify(meta));
  body.append('messages', await gzipJson(messages), 'messages.gz');

  return { method, body };
}

const READ_ERROR = 'Could not read this chat from the server.';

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

function remember<T extends { id: string; revision: number }>(chat: T): T {
  // Revisions only grow, so a slow response never moves the base backwards.
  revisions.set(chat.id, Math.max(chat.revision, revisions.get(chat.id) ?? 0));
  return chat;
}

export async function listChats(): Promise<ServerChatSummary[]> {
  return (await send('/api/history'))!.json();
}

async function getRow(idOrUrlId: string): Promise<ServerChatSummary | undefined> {
  const response = await send(chatPath(idOrUrlId), undefined, true);
  return response ? remember(await response.json()) : undefined;
}

export async function getChat(idOrUrlId: string): Promise<ServerChat | undefined> {
  const row = await getRow(idOrUrlId);

  if (!row) {
    return undefined;
  }

  // A row without a readable messages blob is a read failure, never an empty chat (a save would wipe it).
  const response = await send(`${chatPath(row.id)}/messages`, undefined, true);

  if (!response) {
    // Deleted meanwhile (row now 404) is a missing chat; a row that still exists but has no blob is a read failure.
    if (!(await getRow(row.id))) {
      return undefined;
    }

    throw new Error(READ_ERROR);
  }

  let messages: UIMessage[];

  try {
    const stream = response.body!.pipeThrough(new DecompressionStream('gzip'));
    messages = await new Response(stream).json();
  } catch {
    throw new Error(READ_ERROR);
  }

  const revision = Number(response.headers.get('X-Revision')) || row.revision;

  return remember({ ...row, messages, revision });
}

export async function createChat(input: {
  messages: UIMessage[];
  urlId?: string;
  description?: string;
  metadata?: IChatMetadata;
  timestamp?: string;
  importKey?: string;
  projectId?: string;
}): Promise<ServerChat> {
  const { messages, ...meta } = input;
  const post = async () => send('/api/history', await multipartInit('POST', meta, messages));

  // 409 = another create took the same urlId between the server's check and insert; a retry picks the next one.
  const response = await post().catch((error) => (error.status === 409 ? post() : Promise.reject(error)));

  return { ...remember<ServerChatSummary>(await response!.json()), messages };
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
  const baseRevision = revisions.get(id) ?? (await getRow(id))?.revision;

  if (baseRevision === undefined) {
    throw new Error('Chat not found');
  }

  const { messages, ...rest } = patch;
  const meta = { ...rest, baseRevision };

  const response = await send(
    chatPath(id),
    messages ? await multipartInit('PUT', meta, messages) : jsonInit('PUT', meta),
  );

  const { chat, conflict, dropped } = (await response!.json()) as {
    chat: ServerChatSummary;
    conflict: boolean;
    dropped?: boolean;
  };
  remember(chat);

  if (dropped) {
    toast.warning('This project was changed in another browser; your latest changes were not saved there.');
  } else if (conflict) {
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
  const { messages, ...meta } = copy;

  const response = await send(
    chatPath(id),
    messages ? await multipartInit('POST', { copy: meta }, messages) : jsonInit('POST', { copy: meta }),
  );

  return remember((await response!.json()) as ServerChatSummary).urlId;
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
