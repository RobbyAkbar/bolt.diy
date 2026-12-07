import { copyBlobs, deleteChatObjects, getMessagesObject, gzipText, pruneMessages, putMessages } from './blobs';
import { ensureHistorySchema, type HistoryEnv } from './users';
import type { IChatMetadata } from '~/lib/persistence/db';

export type ChatSummary = {
  id: string;
  urlId: string;
  description?: string;
  metadata?: IChatMetadata;
  timestamp: string;
  revision: number;
};

export class PayloadTooLargeError extends Error {
  constructor() {
    super('Chat too large to save to server');
    this.name = 'PayloadTooLargeError';
  }
}

type Row = {
  id: string;
  url_id: string;
  description: string | null;
  metadata: string | null;
  messages: string | null;
  messages_key: string | null;
  timestamp: string;
  revision: number;
};

const SUMMARY_COLUMNS = 'id, url_id, description, metadata, timestamp, revision';

const toSummary = (row: Row): ChatSummary => ({
  id: row.id,
  urlId: row.url_id,
  description: row.description ?? undefined,
  metadata: row.metadata ? JSON.parse(row.metadata) : undefined,
  timestamp: row.timestamp,
  revision: row.revision,
});

const findByImportKey = (env: HistoryEnv, importKey: string) =>
  env.db.prepare('SELECT * FROM chats WHERE user_id = ? AND import_key = ?').bind(env.userId, importKey).first<Row>();

async function findRow(env: HistoryEnv, idOrUrlId: string): Promise<Row | null> {
  await ensureHistorySchema(env.db);

  const byId = await env.db
    .prepare('SELECT * FROM chats WHERE user_id = ? AND id = ?')
    .bind(env.userId, idOrUrlId)
    .first<Row>();

  return (
    byId ??
    (await env.db
      .prepare('SELECT * FROM chats WHERE user_id = ? AND url_id = ?')
      .bind(env.userId, idOrUrlId)
      .first<Row>())
  );
}

export async function listChats(env: HistoryEnv): Promise<ChatSummary[]> {
  await ensureHistorySchema(env.db);

  const { results } = await env.db
    .prepare(`SELECT ${SUMMARY_COLUMNS} FROM chats WHERE user_id = ? ORDER BY updated_at DESC`)
    .bind(env.userId)
    .all<Row>();

  return results.map(toSummary);
}

export async function getChat(env: HistoryEnv, idOrUrlId: string): Promise<ChatSummary | null> {
  const row = await findRow(env, idOrUrlId);

  return row ? toSummary(row) : null;
}

export async function readMessages(
  env: HistoryEnv,
  idOrUrlId: string,
): Promise<{ body: ArrayBuffer; revision: number } | null> {
  let row = await findRow(env, idOrUrlId);

  for (let attempt = 0; row; attempt++) {
    if (!row.messages_key) {
      return { body: await gzipText(row.messages ?? '[]'), revision: row.revision };
    }

    const object = await getMessagesObject(env, row.messages_key);

    if (object) {
      return { body: await object.arrayBuffer(), revision: row.revision };
    }

    // A concurrent save may have flipped the pointer and pruned the old blob: re-read the row once.
    row = attempt === 0 ? await findRow(env, row.id) : null;
  }

  return null;
}

async function uniqueUrlId(env: HistoryEnv, wanted: string): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? wanted : `${wanted}-${n}`;

    const taken = await env.db
      .prepare('SELECT 1 AS taken FROM chats WHERE user_id = ? AND url_id = ?')
      .bind(env.userId, candidate)
      .first();

    if (!taken) {
      return candidate;
    }
  }
}

type NewChat = {
  messagesGz?: ArrayBuffer;
  urlId?: string;
  description?: string;
  metadata?: IChatMetadata;
  timestamp?: string;
  importKey?: string;
};

// messagesGz is optional here only so copyChat can clone a chat that has no messages.
async function insertChat(env: HistoryEnv, input: NewChat): Promise<ChatSummary & { existed?: boolean }> {
  await ensureHistorySchema(env.db);

  if (input.importKey) {
    const existing = await findByImportKey(env, input.importKey);

    if (existing) {
      return { ...toSummary(existing), existed: true };
    }
  }

  const id = crypto.randomUUID();
  const urlId = await uniqueUrlId(env, input.urlId || id);
  const now = new Date().toISOString();
  const timestamp = input.timestamp ?? now;
  const key = input.messagesGz ? await putMessages(env, id, input.messagesGz) : null;

  try {
    await env.db
      .prepare(
        'INSERT INTO chats (id, user_id, url_id, description, metadata, messages_key, timestamp, revision, import_key, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
      )
      .bind(
        id,
        env.userId,
        urlId,
        input.description ?? null,
        input.metadata ? JSON.stringify(input.metadata) : null,
        key,
        timestamp,
        input.importKey ?? null,
        now,
      )
      .run();
  } catch (error) {
    await pruneMessages(env, id, null);
    throw error;
  }

  return { id, urlId, description: input.description, metadata: input.metadata, timestamp, revision: 1 };
}

export const createChat = (env: HistoryEnv, input: NewChat & { messagesGz: ArrayBuffer }) => insertChat(env, input);

export async function updateChat(
  env: HistoryEnv,
  id: string,
  patch: { messagesGz?: ArrayBuffer; description?: string; metadata?: IChatMetadata; baseRevision: number },
): Promise<{ chat: ChatSummary; conflict: boolean; dropped: boolean } | null> {
  await ensureHistorySchema(env.db);

  const key = patch.messagesGz ? await putMessages(env, id, patch.messagesGz) : null;

  /*
   * One atomic statement: the revision is bumped in SQL so concurrent saves cannot both claim the same one.
   * Match by id only: urlIds are for lookups, not writes.
   */
  const row = await env.db
    .prepare(
      'UPDATE chats SET description = COALESCE(?, description), metadata = COALESCE(?, metadata), messages = CASE WHEN ? IS NOT NULL AND (messages_key IS NULL OR ? > messages_key) THEN NULL ELSE messages END, messages_key = CASE WHEN ? IS NOT NULL AND (messages_key IS NULL OR ? > messages_key) THEN ? ELSE messages_key END, revision = revision + 1, updated_at = ? WHERE user_id = ? AND id = ? RETURNING *',
    )
    .bind(
      patch.description ?? null,
      patch.metadata ? JSON.stringify(patch.metadata) : null,
      key,
      key,
      key,
      key,
      key,
      new Date().toISOString(),
      env.userId,
      id,
    )
    .first<Row>();

  // A save whose key lost the race (or whose chat was deleted) must not leave its own blob behind.
  const lost = !!key && row?.messages_key !== key;

  if (key && lost) {
    await env.blobs.delete(key);
  } else if (key) {
    await pruneMessages(env, id, key);
  }

  return row
    ? { chat: toSummary(row), conflict: lost || (!!key && row.revision - 1 !== patch.baseRevision), dropped: lost }
    : null;
}

export async function deleteChat(env: HistoryEnv, id: string): Promise<boolean> {
  const current = await findRow(env, id);

  if (!current || current.id !== id) {
    return false;
  }

  await env.db.prepare('DELETE FROM chats WHERE user_id = ? AND id = ?').bind(env.userId, id).run();
  await deleteChatObjects(env, id);

  return true;
}

export async function copyChat(
  env: HistoryEnv,
  id: string,
  input: { description: string; messagesGz?: ArrayBuffer; metadata?: IChatMetadata },
): Promise<ChatSummary | null> {
  const source = await findRow(env, id);

  if (!source || source.id !== id) {
    return null;
  }

  let messagesGz = input.messagesGz;

  // A missing source blob must not become an empty copy: readMessages retries once with a fresh pointer.
  if (!messagesGz) {
    const read = await readMessages(env, id);

    if (!read) {
      return null;
    }

    messagesGz = read.body;
  }

  const copy = await insertChat(env, {
    messagesGz,
    description: input.description,
    metadata: input.metadata ?? toSummary(source).metadata,
  });
  await copyBlobs(env, id, copy.id);

  return copy;
}
