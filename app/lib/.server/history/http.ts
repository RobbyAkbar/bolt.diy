import { PayloadTooLargeError } from './chats';
import { requireHistoryUser, type HistoryEnv } from './users';
import type { UsageContext } from '~/lib/.server/usage/identity';

export const notFound = () => Response.json({ error: 'Not found' }, { status: 404 });

/* Auth + uniform error mapping for the history routes. */
export async function withHistory(
  args: { request: Request; context: unknown },
  handler: (env: HistoryEnv) => Promise<Response>,
): Promise<Response> {
  const env = await requireHistoryUser(args.request, args.context as UsageContext);

  if (env instanceof Response) {
    return env;
  }

  try {
    return await handler(env);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return Response.json({ error: 'Chat too large to save to server.' }, { status: 413 });
    }

    // Concurrent create lost the check-then-insert race on a unique index.
    if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) {
      return Response.json({ error: 'conflict, retry' }, { status: 409 });
    }

    throw error;
  }
}

export const MAX_JSON_BYTES = 4 * 1024 * 1024;

/* Shared Node/miniflare process: refuse unknown or oversized bodies before buffering them. Throws PayloadTooLargeError (413). */
export async function readBody(request: Request, limit: number): Promise<ArrayBuffer> {
  const length = Number(request.headers.get('Content-Length'));

  if (!request.headers.has('Content-Length') || !(length <= limit)) {
    throw new PayloadTooLargeError();
  }

  const body = await request.arrayBuffer();

  if (body.byteLength > limit) {
    throw new PayloadTooLargeError();
  }

  return body;
}

export async function readJson<T>(request: Request): Promise<T | null> {
  const body = await readBody(request, MAX_JSON_BYTES);

  try {
    return JSON.parse(new TextDecoder().decode(body)) as T;
  } catch {
    return null;
  }
}

export const isPlainObject = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isString = (value: unknown) => typeof value === 'string';

const fieldChecks: Record<string, (value: unknown) => boolean> = {
  messages: Array.isArray,
  description: isString,
  urlId: isString,
  importKey: isString,
  metadata: isPlainObject,
  timestamp: (value) => isString(value) && !Number.isNaN(Date.parse(value as string)),
  baseRevision: Number.isFinite,
};

/** 400 response for the first present-but-malformed known field, or null when the body is well shaped. */
export function invalidFields(body: Record<string, unknown>): Response | null {
  const bad = Object.keys(fieldChecks).find((key) => body[key] !== undefined && !fieldChecks[key](body[key]));
  return bad ? Response.json({ error: `invalid ${bad}` }, { status: 400 }) : null;
}
