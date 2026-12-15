import { deleteMessageObjects, getMessagesObject, gzipText, pruneMessages, putMessages } from './blobs';
import { ensureHistorySchema } from './users';
import type { OrgEnv } from '~/lib/.server/org/auth';
import { resolveProjectRole } from '~/lib/.server/projects/access';
import { UNTITLED } from '~/lib/.server/projects/ids';
import { acquireLease } from '~/lib/.server/projects/leases';
import { createProject, getProject, type Project, type ProjectRole } from '~/lib/.server/projects/store';
import type { IChatMetadata } from '~/lib/persistence/db';

export type ChatSummary = {
  id: string;
  urlId: string;
  description?: string;
  metadata?: IChatMetadata;
  timestamp: string;
  revision: number;
  projectId: string;
  authorId: string;
  authorName: string;
};

export type Thread = { chat: ChatSummary; project: Project; role: ProjectRole };

export class PayloadTooLargeError extends Error {
  constructor() {
    super('Chat too large to save to server');
    this.name = 'PayloadTooLargeError';
  }
}

type Row = {
  id: string;
  user_id: string;
  url_id: string;
  description: string | null;
  metadata: string | null;
  messages: string | null;
  messages_key: string | null;
  timestamp: string;
  revision: number;
  project_id: string;
  author_name: string;
};

// Every read joins the author's name; `c.*` keeps messages/messages_key for readMessages.
const SELECT =
  'SELECT c.*, COALESCE(u.display_name, c.user_id) AS author_name FROM chats c LEFT JOIN users u ON u.id = c.user_id';

const toSummary = (row: Row): ChatSummary => ({
  id: row.id,
  urlId: row.url_id,
  description: row.description ?? undefined,
  metadata: row.metadata ? JSON.parse(row.metadata) : undefined,
  timestamp: row.timestamp,
  revision: row.revision,
  projectId: row.project_id,
  authorId: row.user_id,
  authorName: row.author_name,
});

const findByImportKey = (env: OrgEnv, importKey: string) =>
  env.db.prepare(`${SELECT} WHERE c.user_id = ? AND c.import_key = ?`).bind(env.userId, importKey).first<Row>();

const rowById = (env: OrgEnv, id: string) => env.db.prepare(`${SELECT} WHERE c.id = ?`).bind(id).first<Row>();

async function threadOf(env: OrgEnv, row: Row): Promise<{ row: Row; thread: Thread } | null> {
  const project = row.project_id ? await getProject(env.db, row.project_id) : null;
  const role = project ? await resolveProjectRole(env.db, env.user, project) : null;

  return project && role ? { row, thread: { chat: toSummary(row), project, role } } : null;
}

/* By id first; a urlId is only unique per author, so the caller's own thread wins, then the newest one they may see. */
async function findThread(env: OrgEnv, idOrUrlId: string): Promise<{ row: Row; thread: Thread } | null> {
  await ensureHistorySchema(env.db);

  const byId = await rowById(env, idOrUrlId);

  if (byId) {
    return threadOf(env, byId);
  }

  const { results } = await env.db
    .prepare(`${SELECT} WHERE c.url_id = ? ORDER BY (c.user_id = ?) DESC, c.updated_at DESC`)
    .bind(idOrUrlId, env.userId)
    .all<Row>();

  for (const row of results) {
    const found = await threadOf(env, row);

    if (found) {
      return found;
    }
  }

  return null;
}

/** null when the thread does not exist or the caller has no role in its project. */
export async function getThread(env: OrgEnv, idOrUrlId: string): Promise<Thread | null> {
  return (await findThread(env, idOrUrlId))?.thread ?? null;
}

export async function getChat(env: OrgEnv, idOrUrlId: string): Promise<ChatSummary | null> {
  return (await getThread(env, idOrUrlId))?.chat ?? null;
}

/** The threads the caller wrote, across projects. */
export async function listChats(env: OrgEnv): Promise<ChatSummary[]> {
  await ensureHistorySchema(env.db);

  const { results } = await env.db
    .prepare(`${SELECT} WHERE c.user_id = ? ORDER BY c.updated_at DESC`)
    .bind(env.userId)
    .all<Row>();

  return results.map(toSummary);
}

/** Every thread of the project, newest first. The caller checks access to the project. */
export async function listThreads(env: OrgEnv, projectId: string): Promise<ChatSummary[]> {
  await ensureHistorySchema(env.db);

  const { results } = await env.db
    .prepare(`${SELECT} WHERE c.project_id = ? ORDER BY c.updated_at DESC`)
    .bind(projectId)
    .all<Row>();

  return results.map(toSummary);
}

export async function readMessages(
  env: OrgEnv,
  idOrUrlId: string,
): Promise<{ body: ArrayBuffer; revision: number } | null> {
  let row: Row | null = (await findThread(env, idOrUrlId))?.row ?? null;

  for (let attempt = 0; row; attempt++) {
    if (!row.messages_key) {
      return { body: await gzipText(row.messages ?? '[]'), revision: row.revision };
    }

    const object = await getMessagesObject(env, row.messages_key);

    if (object) {
      return { body: await object.arrayBuffer(), revision: row.revision };
    }

    // A concurrent save may have flipped the pointer and pruned the old blob: re-read the row once.
    row = attempt === 0 ? await rowById(env, row.id) : null;
  }

  return null;
}

async function uniqueUrlId(env: OrgEnv, wanted: string): Promise<string> {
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
  urlId?: string;
  description?: string;
  metadata?: IChatMetadata;
  timestamp?: string;
  importKey?: string;
};

/**
 * Without projectId the chat becomes the first thread of a new project owned (and leased) by the author.
 * With projectId the route has already checked that the author may hold its workspace.
 */
export async function createChat(
  env: OrgEnv,
  input: NewChat & { messagesGz: ArrayBuffer; projectId?: string },
): Promise<ChatSummary & { existed?: boolean; createdProject?: boolean }> {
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
  const key = await putMessages(env, id, input.messagesGz);

  const created = input.projectId
    ? null
    : await createProject(env.db, { name: input.description?.trim() || UNTITLED, ownerId: env.userId });

  const projectId = input.projectId ?? created!.id;

  try {
    await env.db
      .prepare(
        'INSERT INTO chats (id, user_id, url_id, description, metadata, messages_key, timestamp, revision, import_key, updated_at, project_id) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)',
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
        projectId,
      )
      .run();
  } catch (error) {
    await pruneMessages(env, id, null);

    // A lost create race (unique url_id/import_key) must not leave an empty project behind.
    if (created) {
      await env.db.batch([
        env.db.prepare('DELETE FROM project_members WHERE project_id = ?').bind(created.id),
        env.db.prepare('DELETE FROM projects WHERE id = ?').bind(created.id),
      ]);
    }

    throw error;
  }

  if (created) {
    await acquireLease(env.db, created.id, env.userId, Date.now());
  }

  return {
    id,
    urlId,
    description: input.description,
    metadata: input.metadata,
    timestamp,
    revision: 1,
    projectId,
    authorId: env.userId,
    authorName: env.user.name,
    ...(created ? { createdProject: true } : {}),
  };
}

/** Author only: the UPDATE matches user_id. */
export async function updateChat(
  env: OrgEnv,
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
    ? {
        chat: toSummary({ ...row, author_name: env.user.name }),
        conflict: lost || (!!key && row.revision - 1 !== patch.baseRevision),
        dropped: lost,
      }
    : null;
}

/** The row and the author's message blobs; the project's snapshot/git stay. The route checks author or owner. */
export async function deleteChat(env: OrgEnv, thread: Thread): Promise<void> {
  await env.db.prepare('DELETE FROM chats WHERE id = ?').bind(thread.chat.id).run();
  await deleteMessageObjects(env, thread.chat.authorId, thread.chat.id);
}
