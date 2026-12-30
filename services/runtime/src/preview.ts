import { createHmac, timingSafeEqual } from 'node:crypto';

export type PreviewClaims = { id: string; owner: string; port: number; exp: number };

/** `p-<16 hex id>-<port>.<domain>`, case-insensitive, optional :port suffix. */
export function parsePreviewHost(host: string | undefined, domain: string): { id: string; port: number } | undefined {
  const name = host?.toLowerCase().replace(/:\d+$/, '');
  const suffix = `.${domain.toLowerCase()}`;

  if (!name?.endsWith(suffix)) {
    return undefined;
  }

  const match = /^p-([0-9a-f]{16})-(\d{1,5})$/.exec(name.slice(0, -suffix.length));
  const port = Number(match?.[2]);

  return match && port >= 1 && port <= 65535 ? { id: match[1], port } : undefined;
}

const mac = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest('base64url');

export function signToken<T extends { exp: number } = PreviewClaims>(secret: string, claims: T): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');

  return `${payload}.${mac(secret, payload)}`;
}

export function verifyToken<T extends { exp: number } = PreviewClaims>(
  secret: string,
  token: string,
  now: number,
): T | undefined {
  const [payload, signature, extra] = token.split('.');

  if (!payload || !signature || extra !== undefined) {
    return undefined;
  }

  const expected = Buffer.from(mac(secret, payload));
  const given = Buffer.from(signature);

  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return undefined;
  }

  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as T;

    return typeof claims.exp === 'number' && claims.exp > now ? claims : undefined;
  } catch {
    return undefined;
  }
}
