import type { UIMessage } from 'ai';
import { copyBlobs, deleteBlobs } from './blobs';
import { ensureHistorySchema, type HistoryEnv } from './users';
import type { IChatMetadata } from '~/lib/persistence/db';

export type ServerChat = {
  id: string;
  urlId: string;
  description?: string;
  metadata?: IChatMetadata;
  messages: UIMessage[];
  timestamp: string;
  revision: number;
};
export type ChatSummary = Omit<ServerChat, 'messages'>;

// D1 rows cap near 2 MB; leave room for the other columns.
const MAX_MESSAGES_BYTES = 1_800_000;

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
  messages?: string;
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

const toChat = (row: Row): ServerChat => ({ ...toSummary(row), messages: JSON.parse(row.messages!) });

function serializeMessages(messages: UIMessage[]): string {
  const json = JSON.stringify(messages);

  if (new TextEncoder().encode(json).length > MAX_MESSAGES_BYTES) {
    throw new PayloadTooLargeError();
  }

  return json;
}

const findByImportKey = (env: HistoryEnv, importKey: string) =>
  env.db.prepare('SELECT * FROM chats WHERE user_id = ? AND import_key = ?').bind(env.userId, importKey).first<Row>();

export async function listChats(env: HistoryEnv): Promise<ChatSummary[]> {
  await ensureHistorySchema(env.db);

  const { results } = await env.db
    .prepare(`SELECT ${SUMMARY_COLUMNS} FROM chats WHERE user_id = ? ORDER BY updated_at DESC`)
    .bind(env.userId)
    .all<Row>();

  return results.map(toSummary);
}

export async function getChat(env: HistoryEnv, idOrUrlId: string): Promise<ServerChat | null> {
  await ensureHistorySchema(env.db);

  const byId = await env.db
    .prepare('SELECT * FROM chats WHERE user_id = ? AND id = ?')
    .bind(env.userId, idOrUrlId)
    .first<Row>();
  const row =
    byId ??
    (await env.db
      .prepare('SELECT * FROM chats WHERE user_id = ? AND url_id = ?')
      .bind(env.userId, idOrUrlId)
      .first<Row>());

  return row ? toChat(row) : null;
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

export async function createChat(
  env: HistoryEnv,
  input: {
    messages: UIMessage[];
    urlId?: string;
    description?: string;
    metadata?: IChatMetadata;
    timestamp?: string;
    importKey?: string;
  },
): Promise<ServerChat> {
  await ensureHistorySchema(env.db);

  if (input.importKey) {
    const existing = await findByImportKey(env, input.importKey);

    if (existing) {
      return toChat(existing);
    }
  }

  const messages = serializeMessages(input.messages);
  const id = crypto.randomUUID();
  const urlId = await uniqueUrlId(env, input.urlId || id);
  const now = new Date().toISOString();
  const timestamp = input.timestamp ?? now;

  await env.db
    .prepare(
      'INSERT INTO chats (id, user_id, url_id, description, metadata, messages, timestamp, revision, import_key, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)',
    )
    .bind(
      id,
      env.userId,
      urlId,
      input.description ?? null,
      input.metadata ? JSON.stringify(input.metadata) : null,
      messages,
      timestamp,
      input.importKey ?? null,
      now,
    )
    .run();

  return {
    id,
    urlId,
    description: input.description,
    metadata: input.metadata,
    messages: input.messages,
    timestamp,
    revision: 1,
  };
}

export async function updateChat(
  env: HistoryEnv,
  id: string,
  patch: { messages?: UIMessage[]; description?: string; metadata?: IChatMetadata; baseRevision: number },
): Promise<{ chat: ServerChat; conflict: boolean } | null> {
  const current = await getChat(env, id);

  // Match by id only: urlIds are for lookups, not writes.
  if (!current || current.id !== id) {
    return null;
  }

  const next: ServerChat = {
    ...current,
    messages: patch.messages ?? current.messages,
    description: patch.description ?? current.description,
    metadata: patch.metadata ?? current.metadata,
    revision: current.revision + 1,
  };

  const messages = patch.messages ? serializeMessages(patch.messages) : JSON.stringify(current.messages);

  await env.db
    .prepare(
      'UPDATE chats SET description = ?, metadata = ?, messages = ?, revision = ?, updated_at = ? WHERE user_id = ? AND id = ?',
    )
    .bind(
      next.description ?? null,
      next.metadata ? JSON.stringify(next.metadata) : null,
      messages,
      next.revision,
      new Date().toISOString(),
      env.userId,
      id,
    )
    .run();

  return { chat: next, conflict: patch.baseRevision !== current.revision };
}

export async function deleteChat(env: HistoryEnv, id: string): Promise<boolean> {
  const current = await getChat(env, id);

  if (!current || current.id !== id) {
    return false;
  }

  await env.db.prepare('DELETE FROM chats WHERE user_id = ? AND id = ?').bind(env.userId, id).run();
  await deleteBlobs(env, id);

  return true;
}

export async function copyChat(
  env: HistoryEnv,
  id: string,
  input: { description: string; messages?: UIMessage[]; metadata?: IChatMetadata },
): Promise<ServerChat | null> {
  const source = await getChat(env, id);

  if (!source || source.id !== id) {
    return null;
  }

  const copy = await createChat(env, {
    messages: input.messages ?? source.messages,
    description: input.description,
    metadata: input.metadata ?? source.metadata,
  });
  await copyBlobs(env, id, copy.id);

  return copy;
}
