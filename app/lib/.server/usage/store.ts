import { getRequestUser, type UsageContext } from './identity';
import { migrate } from '~/lib/.server/db/migrations';
import { createScopedLogger } from '~/utils/logger';

const logger = createScopedLogger('Usage');

export type UsageEndpoint = 'chat' | 'enhancer' | 'llmcall' | 'commit-message' | 'template-suggest';
export type UsageTokens = { inputTokens?: number; outputTokens?: number; totalTokens?: number };

/** ISO dates `YYYY-MM-DD`, both inclusive. */
export type UsageRange = { from: string; to: string };

type KeySource = 'server' | 'user';

let warnedMissingDb = false;

export function ensureSchema(db: D1Database): Promise<void> {
  return migrate(db);
}

const count = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;

export async function recordUsage(
  db: D1Database,
  row: {
    ts: string;
    user: string;
    endpoint: UsageEndpoint;
    provider: string;
    model: string;
    keySource: KeySource;
    tokens: UsageTokens;
    userId?: string | null;
    projectId?: string | null;
    taskClass?: string | null;
  },
): Promise<void> {
  await ensureSchema(db);

  const input = count(row.tokens.inputTokens);
  const output = count(row.tokens.outputTokens);
  const total = count(row.tokens.totalTokens) || input + output;

  await db
    .prepare(
      'INSERT INTO usage (ts, user, endpoint, provider, model, input_tokens, output_tokens, total_tokens, key_source, user_id, project_id, task_class) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      row.ts,
      row.user,
      row.endpoint,
      row.provider,
      row.model,
      input,
      output,
      total,
      row.keySource,
      row.userId ?? null,
      row.projectId ?? null,
      row.taskClass ?? null,
    )
    .run();
}

export function trackUsage(args: {
  context: UsageContext;
  request: Request;
  endpoint: UsageEndpoint;
  provider: string;
  model: string;
  apiKeys: Record<string, string>;
  usage: UsageTokens | undefined | PromiseLike<UsageTokens | undefined>;
  userId?: string | null;
  projectId?: string | null;
  taskClass?: string | null;
  keySource?: KeySource;
}): Promise<void> {
  const { context, request, endpoint, provider, model, apiKeys } = args;
  const user = getRequestUser(request, context);
  const db = context.cloudflare?.env?.USAGE_DB as D1Database | undefined;

  if (!user) {
    return Promise.resolve();
  }

  if (!db) {
    if (!warnedMissingDb) {
      warnedMissingDb = true;
      logger.warn('USAGE_DB binding is missing; token usage is not recorded');
    }

    return Promise.resolve();
  }

  const work = (async () => {
    try {
      const tokens = (await args.usage) ?? {};
      await recordUsage(db, {
        ts: new Date().toISOString(),
        user,
        endpoint,
        provider,
        model,
        keySource: args.keySource ?? (apiKeys[provider] ? 'user' : 'server'),
        tokens,
        userId: args.userId,
        projectId: args.projectId,
        taskClass: args.taskClass,
      });
    } catch (error) {
      logger.error('Failed to record token usage', error);
    }
  })();

  context.cloudflare?.ctx?.waitUntil(work);

  return work;
}

/*
 * A chat request is recorded once, on its last segment: any stop other than a
 * length continuation, or a length stop once no continuation is left (the route
 * then throws, and the tokens would otherwise never be recorded).
 */
export function isFinalChatSegment(finishReason: string | undefined, segmentsUsed: number, maxSegments: number) {
  return finishReason !== 'length' || segmentsUsed >= maxSegments;
}

/** First instant of the calendar month (UTC) containing `now`. */
export function monthStart(now: Date): string {
  return `${now.toISOString().slice(0, 7)}-01T00:00:00.000Z`;
}

/** Company-key tokens this UTC month; for one user (by user_id) or, without userId, for everyone. */
export async function getMonthlyServerTokens(db: D1Database, now: Date, userId?: string): Promise<number> {
  await ensureSchema(db);

  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(total_tokens), 0) AS total FROM usage WHERE key_source = 'server' AND ts >= ?${userId === undefined ? '' : ' AND user_id = ?'}`,
    )
    .bind(...(userId === undefined ? [monthStart(now)] : [monthStart(now), userId]))
    .first<{ total: number }>();

  return row?.total ?? 0;
}

function rangeBounds({ from, to }: UsageRange): [string, string] {
  const end = new Date(`${to}T00:00:00.000Z`);
  end.setUTCDate(end.getUTCDate() + 1);

  return [`${from}T00:00:00.000Z`, end.toISOString()];
}

export type UsageSummaryRow = {
  user: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  serverTokens: number;
  userTokens: number;
};

export type UserBreakdown = {
  byModel: Array<{ provider: string; model: string; keySource: KeySource; requests: number; totalTokens: number }>;
  daily: Array<{ day: string; requests: number; totalTokens: number }>;
};

export async function getUsageSummary(db: D1Database, range: UsageRange): Promise<UsageSummaryRow[]> {
  await ensureSchema(db);

  const { results } = await db
    .prepare(
      `SELECT user, COUNT(*) AS requests, SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
        SUM(total_tokens) AS totalTokens,
        SUM(CASE WHEN key_source = 'server' THEN total_tokens ELSE 0 END) AS serverTokens,
        SUM(CASE WHEN key_source = 'user' THEN total_tokens ELSE 0 END) AS userTokens
      FROM usage WHERE ts >= ? AND ts < ? GROUP BY user ORDER BY totalTokens DESC, user ASC`,
    )
    .bind(...rangeBounds(range))
    .all<UsageSummaryRow>();

  return results;
}

export async function getUserBreakdown(db: D1Database, user: string, range: UsageRange): Promise<UserBreakdown> {
  await ensureSchema(db);

  const [start, end] = rangeBounds(range);

  const byModel = await db
    .prepare(
      `SELECT provider, model, key_source AS keySource, COUNT(*) AS requests, SUM(total_tokens) AS totalTokens
      FROM usage WHERE user = ? AND ts >= ? AND ts < ?
      GROUP BY provider, model, key_source ORDER BY totalTokens DESC, provider, model, key_source`,
    )
    .bind(user, start, end)
    .all<UserBreakdown['byModel'][number]>();

  const daily = await db
    .prepare(
      `SELECT substr(ts, 1, 10) AS day, COUNT(*) AS requests, SUM(total_tokens) AS totalTokens
      FROM usage WHERE user = ? AND ts >= ? AND ts < ? GROUP BY day ORDER BY day`,
    )
    .bind(user, start, end)
    .all<UserBreakdown['daily'][number]>();

  return { byModel: byModel.results, daily: daily.results };
}
