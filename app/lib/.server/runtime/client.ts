import { readEnv, type UsageContext } from '~/lib/.server/usage/identity';

/** The message of a call that got no answer (timeout, network), so its outcome is unknown. */
export const RUNTIME_UNREACHABLE = 'Runtime unreachable';

export class RuntimeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** POST <RAKIT_RUNTIME_URL or http://runtime:7070><path> with X-Rakit-Internal; 10 s timeout unless given. */
export async function callRuntime<T>(
  context: UsageContext,
  path: string,
  body: unknown,
  timeoutMs = 10_000,
  doFetch: typeof fetch = fetch,
): Promise<T> {
  const secret = readEnv(context, 'RAKIT_INTERNAL_SECRET');

  if (!secret || secret.length < 32) {
    throw new RuntimeError('Runtime not configured', 503);
  }

  const base = (readEnv(context, 'RAKIT_RUNTIME_URL') || 'http://runtime:7070').replace(/\/+$/, '');

  let res: Response;

  try {
    res = await doFetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rakit-internal': secret },
      body: JSON.stringify(body),

      // workerd rejects 'error'; with 'manual' a 3xx is a non-2xx below, so the secret never follows it.
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new RuntimeError(RUNTIME_UNREACHABLE, 503);
  }

  if (!res.ok) {
    const parsed = await res
      .json<Record<string, unknown>>()
      .then((j) => (j && typeof j === 'object' ? j : undefined))
      .catch(() => undefined);

    const text = typeof parsed?.error === 'string' ? parsed.error : '';

    throw new RuntimeError(text || `Runtime responded ${res.status}`, res.status, parsed);
  }

  return (await res.json()) as T;
}
