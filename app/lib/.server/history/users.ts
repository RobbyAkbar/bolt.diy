import { getAuthHeaderName, getRequestUser, type UsageContext } from '~/lib/.server/usage/identity';

export type HistoryEnv = { db: D1Database; blobs: R2Bucket; userId: string };

const schemaReady = new WeakMap<D1Database, Promise<void>>();

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, created_at TEXT)',
  'CREATE TABLE IF NOT EXISTS user_identities (provider TEXT, subject TEXT, user_id TEXT, PRIMARY KEY (provider, subject))',
  'CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, user_id TEXT, url_id TEXT, description TEXT, metadata TEXT, messages TEXT, timestamp TEXT, revision INTEGER, import_key TEXT, updated_at TEXT)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_chats_user_url ON chats(user_id, url_id)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_chats_user_import ON chats(user_id, import_key)',
  'CREATE INDEX IF NOT EXISTS idx_chats_user_updated ON chats(user_id, updated_at)',
];

export function ensureHistorySchema(db: D1Database): Promise<void> {
  let ready = schemaReady.get(db);

  if (!ready) {
    ready = (async () => {
      for (const sql of SCHEMA) {
        await db.prepare(sql).run();
      }

      // CREATE TABLE IF NOT EXISTS never alters a table that predates the column.
      const { results } = await db.prepare('PRAGMA table_info(chats)').all<{ name: string }>();

      if (!results.some((c) => c.name === 'messages_key')) {
        await db.prepare('ALTER TABLE chats ADD COLUMN messages_key TEXT').run();
      }
    })();

    // A failed attempt is forgotten so the next request retries.
    ready.catch(() => schemaReady.delete(db));
    schemaReady.set(db, ready);
  }

  return ready;
}

export async function resolveUserId(db: D1Database, provider: string, subject: string): Promise<string> {
  await ensureHistorySchema(db);

  const lookup = () =>
    db.prepare('SELECT user_id FROM user_identities WHERE provider = ? AND subject = ?').bind(provider, subject).first<{
      user_id: string;
    }>();

  const existing = await lookup();

  if (existing) {
    return existing.user_id;
  }

  // The identity row is the arbiter: if a concurrent call won, the select below returns its id.
  const id = crypto.randomUUID();
  await db
    .prepare('INSERT OR IGNORE INTO user_identities (provider, subject, user_id) VALUES (?, ?, ?)')
    .bind(provider, subject, id)
    .run();

  const winner = (await lookup())!.user_id;

  if (winner === id) {
    await db
      .prepare('INSERT OR IGNORE INTO users (id, created_at) VALUES (?, ?)')
      .bind(id, new Date().toISOString())
      .run();
  }

  return winner;
}

export async function requireHistoryUser(request: Request, context: UsageContext): Promise<HistoryEnv | Response> {
  const env = context.cloudflare?.env;
  const db = env?.USAGE_DB;
  const blobs = env?.HISTORY_BLOBS;

  if (!getAuthHeaderName(context) || !db || !blobs) {
    return new Response('Not found', { status: 404 });
  }

  const user = getRequestUser(request, context);

  if (!user) {
    return Response.json({ error: 'Authentication required' }, { status: 401 });
  }

  return { db, blobs, userId: await resolveUserId(db, 'basic', user) };
}
