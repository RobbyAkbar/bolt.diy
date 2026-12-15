export type Access = 'none' | 'read' | 'write';
export type Grant = { access: Access; quotaOwner: string | null; retain: boolean };
export type Query = { subject?: string; sandboxId?: string; host?: string };
/** `fresh` skips the cache for this call (the answer still refreshes it); sockets use it to see revocations. */
export type Authorize = (query: Query, need?: 'read' | 'write', opts?: { fresh?: boolean }) => Promise<Grant>;

const RANK: Record<Access, number> = { none: 0, read: 1, write: 2 };
const MAX_ENTRIES = 10_000;

// App unreachable or confused: deny access, but ask the app to keep volumes (never delete on a failed lookup).
const DENIED: Grant = { access: 'none', quotaOwner: null, retain: true };

export function allows(access: Access, need: 'read' | 'write') {
  return RANK[access] >= RANK[need];
}

function parse(body: any): Grant | undefined {
  const { access, quotaOwner, retain } = body ?? {};

  if (!(access in RANK) || typeof retain !== 'boolean' || (quotaOwner !== null && typeof quotaOwner !== 'string')) {
    return undefined;
  }

  return { access, quotaOwner, retain };
}

export function createAuthorize(opts: {
  url: string;
  secret: string;
  fetch?: typeof fetch;
  now?: () => number;
  ttlMs?: number;
  denyTtlMs?: number;
}): Authorize {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? Date.now;
  const ttlMs = opts.ttlMs ?? 60_000;
  const denyTtlMs = opts.denyTtlMs ?? 5_000;
  const cache = new Map<string, { grant: Grant; at: number }>();

  return async (query, need, call) => {
    const key = `${query.subject ?? ''}\0${query.sandboxId ?? query.host ?? ''}`;
    const hit = call?.fresh ? undefined : cache.get(key);

    if (hit) {
      const age = now() - hit.at;
      const ttl = need && !allows(hit.grant.access, need) ? denyTtlMs : ttlMs;

      if (age < ttl) {
        return hit.grant;
      }
    }

    try {
      const response = await doFetch(opts.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-rakit-internal': opts.secret },
        body: JSON.stringify(query),
      });
      const grant = response.ok ? parse(await response.json()) : undefined;

      if (!grant) {
        return DENIED;
      }

      if (cache.size >= MAX_ENTRIES) {
        cache.clear();
      }

      cache.set(key, { grant, at: now() });

      return grant;
    } catch {
      return DENIED;
    }
  };
}
