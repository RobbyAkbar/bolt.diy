export type Access = 'none' | 'read' | 'write';
/** `unavailable`: the app could not be asked (down, timed out, 5xx, not JSON). Not a denial: callers may retry. */
export type Grant = {
  access: Access;
  quotaOwner: string | null;
  retain: boolean;
  unavailable?: true;

  /** Who the subject is; only in the answer to an `app` query. */
  profile?: { name: string; email: string | null };
};
export type Query = { subject?: string; sandboxId?: string; host?: string; app?: string };
/** `fresh` skips the cache for this call (the answer still refreshes it); sockets use it to see revocations. */
export type Authorize = (query: Query, need?: 'read' | 'write', opts?: { fresh?: boolean }) => Promise<Grant>;

const RANK: Record<Access, number> = { none: 0, read: 1, write: 2 };
const MAX_ENTRIES = 10_000;

// App confused (4xx, malformed grant): deny access, but keep volumes (never delete on a failed lookup).
const DENIED: Grant = { access: 'none', quotaOwner: null, retain: true };
const UNAVAILABLE: Grant = { ...DENIED, unavailable: true };

/** Consecutive unanswered socket rechecks after which an open socket is closed anyway (about 5 minutes at 60 s). */
export const MAX_RECHECK_FAILURES = 5;

export function allows(access: Access, need: 'read' | 'write') {
  return RANK[access] >= RANK[need];
}

function parse(body: any): Grant | undefined {
  const { access, quotaOwner, retain, profile } = body ?? {};

  if (!(access in RANK) || typeof retain !== 'boolean' || (quotaOwner !== null && typeof quotaOwner !== 'string')) {
    return undefined;
  }

  if (profile === undefined) {
    return { access, quotaOwner, retain };
  }

  const { name, email } = profile ?? {};

  if (typeof name !== 'string' || (email !== null && typeof email !== 'string')) {
    return undefined;
  }

  return { access, quotaOwner, retain, profile: { name, email } };
}

export function createAuthorize(opts: {
  url: string;
  secret: string;
  fetch?: typeof fetch;
  now?: () => number;
  ttlMs?: number;
  denyTtlMs?: number;
  timeoutMs?: number;
}): Authorize {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? 60_000;
  const denyTtlMs = opts.denyTtlMs ?? 5_000;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const cache = new Map<string, { grant: Grant; at: number }>();
  const pending = new Map<string, Promise<Grant>>();
  let loggedAt = -Infinity;

  // One line a minute at most: a wrong secret or host check would otherwise flood the log. Never logs the secret.
  const fail = (grant: Grant, cause: string) => {
    if (now() - loggedAt >= 60_000) {
      loggedAt = now();
      console.error(`[runtime] authorize: ${grant.unavailable ? 'app unavailable' : 'denied'} (${cause})`);
    }

    return grant;
  };

  const request = async (query: Query, key: string): Promise<Grant> => {
    let body: unknown;

    try {
      const response = await doFetch(opts.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakit-internal': opts.secret },
        body: JSON.stringify(query),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (response.status >= 500) {
        return fail(UNAVAILABLE, `HTTP ${response.status}`);
      }

      if (!response.ok) {
        return fail(DENIED, `HTTP ${response.status}`);
      }

      body = await response.json();
    } catch (error) {
      return fail(UNAVAILABLE, (error as Error)?.name ?? 'Error');
    }

    const grant = parse(body);

    if (!grant) {
      return fail(DENIED, 'malformed grant');
    }

    if (cache.size >= MAX_ENTRIES) {
      cache.clear();
    }

    cache.set(key, { grant, at: now() });

    return grant;
  };

  return async (query, need, call) => {
    const about = query.app === undefined ? (query.sandboxId ?? query.host ?? '') : `app:${query.app}`;
    const key = `${query.subject ?? ''}\0${about}`;
    const hit = call?.fresh ? undefined : cache.get(key);

    if (hit) {
      const age = now() - hit.at;
      const ttl = need && !allows(hit.grant.access, need) ? denyTtlMs : ttlMs;

      if (age < ttl) {
        return hit.grant;
      }
    }

    if (call?.fresh) {
      return request(query, key);
    }

    const answer = pending.get(key) ?? request(query, key).finally(() => pending.delete(key));
    pending.set(key, answer);

    return answer;
  };
}
