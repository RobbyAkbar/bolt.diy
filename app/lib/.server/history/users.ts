import { migrate } from '~/lib/.server/db/migrations';
import { getAuthHeaderName, getRequestUser, type UsageContext } from '~/lib/.server/usage/identity';

export type HistoryEnv = { db: D1Database; blobs: R2Bucket; userId: string };

export function ensureHistorySchema(db: D1Database): Promise<void> {
  return migrate(db);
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
